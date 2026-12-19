const std = @import("std");

const krun = @import("libkrun.zig");
const c = std.c;

const Config = struct {
    kernelPath: []const u8,
    initrdPath: []const u8,
    rootDiskPath: ?[]const u8 = null,
    rootDiskFormat: ?DiskFormat = null,
    rootDiskReadOnly: bool = false,
    memoryMiB: u32,
    cpus: u8,
    virtioSocketPath: []const u8,
    virtioFsSocketPath: []const u8,
    virtioSshSocketPath: []const u8,
    virtioIngressSocketPath: []const u8,
    append: []const u8,
    console: ConsoleMode = .none,
    netSocketPath: ?[]const u8 = null,
    netMac: ?[]const u8 = null,
    /// socket of the daemon's FUSE server for a virtio-fs device (`virtiofs-socket` capability)
    virtioFsDeviceSocketPath: ?[]const u8 = null,
    /// virtio-fs tag of that device
    virtioFsDeviceTag: ?[]const u8 = null,
};

/// Optional features of this runner, one per line on `--capabilities`.
/// Hosts check them before using the matching config fields: unknown config
/// fields are ignored, so an older runner would silently drop them.
const capabilities = [_][]const u8{
    "virtiofs-socket",
    "no-tsi",
};

const DiskFormat = enum {
    raw,
    qcow2,
};

const ConsoleMode = enum {
    stdio,
    none,
};

const CliConfig = struct {
    configPath: []const u8,
};

pub fn main(init: std.process.Init) void {
    mainInner(init) catch |err| {
        switch (err) {
            error.InvalidArguments, error.KrunError => {},
            else => std.log.err("fatal: {s}", .{@errorName(err)}),
        }
        std.process.exit(1);
    };
}

fn mainInner(init: std.process.Init) !void {
    const allocator = init.gpa;
    const args = try init.minimal.args.toSlice(init.arena.allocator());

    const cli = try parseArgs(allocator, init.io, args);
    defer allocator.free(cli.configPath);

    const config_bytes = try std.Io.Dir.cwd().readFileAlloc(init.io, cli.configPath, allocator, .limited(1024 * 1024));
    defer allocator.free(config_bytes);

    const parsed = try std.json.parseFromSlice(Config, allocator, config_bytes, .{
        .ignore_unknown_fields = true,
    });
    defer parsed.deinit();

    try runVm(allocator, parsed.value);
}

fn parseArgs(allocator: std.mem.Allocator, io: std.Io, args: []const [:0]const u8) !CliConfig {
    if (args.len == 2 and std.mem.eql(u8, args[1], "--version")) {
        try std.Io.File.stdout().writeStreamingAll(io, "gondolin-krun-runner 0.3.0\n");
        std.process.exit(0);
    }

    if (args.len == 2 and std.mem.eql(u8, args[1], "--capabilities")) {
        for (capabilities) |cap| {
            try std.Io.File.stdout().writeStreamingAll(io, cap);
            try std.Io.File.stdout().writeStreamingAll(io, "\n");
        }
        std.process.exit(0);
    }

    if (args.len == 2 and std.mem.eql(u8, args[1], "--help")) {
        try std.Io.File.stdout().writeStreamingAll(io, "usage: gondolin-krun-runner --config|--config-no-tsi <path>\n");
        std.process.exit(0);
    }

    // `--config-no-tsi`: the host's mark of a VM without a network device;
    // runners before `no-tsi` refuse it here, so they can never boot one
    // (this runner disables the implicit vsock for both)
    const config_flag = if (args.len == 3) args[1] else "";
    if (!std.mem.eql(u8, config_flag, "--config") and !std.mem.eql(u8, config_flag, "--config-no-tsi")) {
        try std.Io.File.stderr().writeStreamingAll(io, "usage: gondolin-krun-runner --config|--config-no-tsi <path>\n");
        return error.InvalidArguments;
    }

    return .{ .configPath = try allocator.dupe(u8, args[2]) };
}

fn runVm(allocator: std.mem.Allocator, cfg: Config) !void {
    _ = krun.krun_init_log(krun.LOG_TARGET_DEFAULT, krun.LOG_LEVEL_WARN, krun.LOG_STYLE_NEVER, 0);

    var c_string_arena = std.heap.ArenaAllocator.init(allocator);
    defer c_string_arena.deinit();
    const c_allocator = c_string_arena.allocator();

    const ctx_raw = krun.krun_create_ctx();
    if (ctx_raw < 0) return krunError("krun_create_ctx", ctx_raw);
    const ctx: u32 = @intCast(ctx_raw);
    errdefer _ = krun.krun_free_ctx(ctx);

    const vm_cfg = krun.krun_set_vm_config(ctx, cfg.cpus, cfg.memoryMiB);
    if (vm_cfg < 0) return krunError("krun_set_vm_config", vm_cfg);

    // The guest's only network is the virtio-net device below (the daemon's
    // mediated stack). libkrun otherwise adds an implicit vsock device with
    // TSI (transparent socket impersonation) when no network device is
    // added: the guest's AF_INET sockets then become unmediated sockets of
    // this process on the host. Gondolin's guest channels are virtio-console
    // ports and virtio-fs, not vsock, so the VM never gets a vsock device.
    const vsock_rc = krun.krun_disable_implicit_vsock(ctx);
    if (vsock_rc < 0) return krunError("krun_disable_implicit_vsock", vsock_rc);

    const kernel_path_z = try c_allocator.dupeSentinel(u8, cfg.kernelPath, 0);
    const initrd_path_z = try c_allocator.dupeSentinel(u8, cfg.initrdPath, 0);
    const append_z = try c_allocator.dupeSentinel(u8, cfg.append, 0);

    const kernel_format: u32 = try detectKernelFormat(cfg.kernelPath);

    const kernel_rc = krun.krun_set_kernel(
        ctx,
        kernel_path_z.ptr,
        kernel_format,
        initrd_path_z.ptr,
        append_z.ptr,
    );
    if (kernel_rc < 0) return krunError("krun_set_kernel", kernel_rc);

    const console_output_path = switch (cfg.console) {
        .none => "/dev/null",
        .stdio => "/dev/stdout",
    };
    const console_output_z = try c_allocator.dupeSentinel(u8, console_output_path, 0);
    const console_rc = krun.krun_set_console_output(ctx, console_output_z.ptr);
    if (console_rc < 0) return krunError("krun_set_console_output", console_rc);

    if (cfg.rootDiskPath) |root_disk_path| {
        const root_disk_path_z = try c_allocator.dupeSentinel(u8, root_disk_path, 0);
        const disk_format: u32 = switch (cfg.rootDiskFormat orelse .raw) {
            .raw => krun.DISK_FORMAT_RAW,
            .qcow2 => krun.DISK_FORMAT_QCOW2,
        };
        const block_id = try c_allocator.dupeSentinel(u8, "root", 0);
        const disk_rc = krun.krun_add_disk2(
            ctx,
            block_id.ptr,
            root_disk_path_z.ptr,
            disk_format,
            cfg.rootDiskReadOnly,
        );
        if (disk_rc < 0) return krunError("krun_add_disk2", disk_rc);
    }

    if (cfg.netSocketPath) |net_socket_path| {
        const net_path_z = try c_allocator.dupeSentinel(u8, net_socket_path, 0);
        var mac = try parseMac(cfg.netMac orelse "02:00:00:00:00:01");
        const net_rc = krun.krun_add_net_unixstream(
            ctx,
            net_path_z.ptr,
            -1,
            &mac,
            krun.COMPAT_NET_FEATURES,
            0,
        );
        if (net_rc < 0) return krunError("krun_add_net_unixstream", net_rc);
    }

    if (cfg.virtioFsDeviceSocketPath) |fs_socket_path| {
        const tag_z = try c_allocator.dupeSentinel(u8, cfg.virtioFsDeviceTag orelse "gondolin", 0);
        const fd = try connectUnixStream(fs_socket_path);
        const fs_rc = krun.krun_add_virtiofs_socket(ctx, tag_z.ptr, fd);
        if (fs_rc < 0) {
            _ = c.close(fd);
            return krunError("krun_add_virtiofs_socket", fs_rc);
        }
    }

    const console_id_raw = krun.krun_add_virtio_console_multiport(ctx);
    if (console_id_raw < 0) return krunError("krun_add_virtio_console_multiport", console_id_raw);
    const console_id: u32 = @intCast(console_id_raw);

    try addConsolePort(c_allocator, ctx, console_id, "virtio-port", cfg.virtioSocketPath);
    try addConsolePort(c_allocator, ctx, console_id, "virtio-fs", cfg.virtioFsSocketPath);
    try addConsolePort(c_allocator, ctx, console_id, "virtio-ssh", cfg.virtioSshSocketPath);
    try addConsolePort(c_allocator, ctx, console_id, "virtio-ingress", cfg.virtioIngressSocketPath);

    const start_rc = krun.krun_start_enter(ctx);
    if (start_rc < 0) return krunError("krun_start_enter", start_rc);
    std.process.exit(@intCast(@mod(start_rc, 256)));
}

fn addConsolePort(
    allocator: std.mem.Allocator,
    ctx: u32,
    console_id: u32,
    port_name: []const u8,
    socket_path: []const u8,
) !void {
    const fd = try connectUnixStream(socket_path);
    const output_fd = c.dup(fd);
    if (output_fd < 0) {
        _ = c.close(fd);
        return error.DupFailed;
    }

    const port_name_z = try allocator.dupeSentinel(u8, port_name, 0);
    const rc = krun.krun_add_console_port_inout(
        ctx,
        console_id,
        port_name_z.ptr,
        fd,
        output_fd,
    );
    if (rc < 0) {
        _ = c.close(fd);
        _ = c.close(output_fd);
        return krunError("krun_add_console_port_inout", rc);
    }
}

fn connectUnixStream(socket_path: []const u8) !c_int {
    const fd = c.socket(c.AF.UNIX, c.SOCK.STREAM, 0);
    if (fd < 0) return error.SocketCreateFailed;
    errdefer _ = c.close(fd);

    var addr: c.sockaddr.un = .{ .path = @splat(0) };

    if (socket_path.len + 1 > addr.path.len) {
        return error.SocketPathTooLong;
    }

    std.mem.copyForwards(u8, addr.path[0..socket_path.len], socket_path);
    addr.path[socket_path.len] = 0;

    const sockaddr_ptr: *const c.sockaddr = @ptrCast(&addr);
    const addr_len: c.socklen_t = @intCast(@offsetOf(c.sockaddr.un, "path") + socket_path.len + 1);

    if (c.connect(fd, sockaddr_ptr, addr_len) != 0) {
        return error.SocketConnectFailed;
    }

    return fd;
}

fn detectKernelFormat(kernel_path: []const u8) !u32 {
    var threaded: std.Io.Threaded = .init_single_threaded;
    const io = threaded.io();
    const file = try std.Io.Dir.cwd().openFile(io, kernel_path, .{});
    defer file.close(io);

    var header: [4]u8 = .{ 0, 0, 0, 0 };
    const n = try file.readPositionalAll(io, &header, 0);

    if (n >= 2 and header[0] == 'M' and header[1] == 'Z') {
        return krun.KERNEL_FORMAT_PE_GZ;
    }

    if (n >= 4 and header[0] == 0x7f and header[1] == 'E' and header[2] == 'L' and header[3] == 'F') {
        return krun.KERNEL_FORMAT_ELF;
    }

    if (n >= 2 and header[0] == 0x1f and header[1] == 0x8b) {
        return krun.KERNEL_FORMAT_IMAGE_GZ;
    }

    if (n >= 3 and header[0] == 'B' and header[1] == 'Z' and header[2] == 'h') {
        return krun.KERNEL_FORMAT_IMAGE_BZ2;
    }

    if (n >= 4 and header[0] == 0x28 and header[1] == 0xb5 and header[2] == 0x2f and header[3] == 0xfd) {
        return krun.KERNEL_FORMAT_IMAGE_ZSTD;
    }

    return krun.KERNEL_FORMAT_RAW;
}

fn parseMac(value: []const u8) ![6]u8 {
    var parts = std.mem.splitScalar(u8, value, ':');
    var mac: [6]u8 = undefined;
    var idx: usize = 0;

    while (parts.next()) |part| {
        if (idx >= mac.len) return error.InvalidMacAddress;
        if (part.len != 2) return error.InvalidMacAddress;
        mac[idx] = try std.fmt.parseUnsigned(u8, part, 16);
        idx += 1;
    }

    if (idx != mac.len) return error.InvalidMacAddress;
    return mac;
}

fn krunError(name: []const u8, rc: i32) error{KrunError} {
    std.log.err("{s} failed: rc={d}", .{ name, rc });
    return error.KrunError;
}
