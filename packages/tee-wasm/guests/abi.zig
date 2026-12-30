//! Frozen `antseed_rt` host ABI (SPEC section 5.2) plus the small amount of
//! JSON handling the guests need. No WASI, no allocator exports.
//!
//! Zig only emits an import for an extern that is referenced, so a guest
//! imports exactly the functions it calls and stays inside its mode allowlist.

const std = @import("std");

// ---------------------------------------------------------------------------
// Host imports
// ---------------------------------------------------------------------------

pub extern "antseed_rt" fn req_meta(out_ptr: [*]u8, out_cap: i32) i32;
pub extern "antseed_rt" fn req_body_read(offset: i32, out_ptr: [*]u8, len: i32) i32;
pub extern "antseed_rt" fn asset_read(asset_id: i32, offset: i32, out_ptr: [*]u8, len: i32) i32;
pub extern "antseed_rt" fn det_random(out_ptr: [*]u8, len: i32) i32;
pub extern "antseed_rt" fn upstream_call_sealed(profile_id: i32, env_ptr: [*]const u8, env_len: i32, env_mode: i32) i32;
pub extern "antseed_rt" fn upstream_stream_to_buyer(profile_id: i32, env_ptr: [*]const u8, env_len: i32, env_mode: i32) i32;
pub extern "antseed_rt" fn upstream_handle_info(handle: i32, out_ptr: [*]u8, out_cap: i32) i32;
pub extern "antseed_rt" fn upstream_call_inspectable(profile_id: i32, env_ptr: [*]const u8, env_len: i32, env_mode: i32) i32;
pub extern "antseed_rt" fn upstream_read_body(handle: i32, offset: i32, out_ptr: [*]u8, len: i32) i32;
pub extern "antseed_rt" fn respond_from_handle(handle: i32) i32;
pub extern "antseed_rt" fn respond_transform_handle(handle: i32, op_id: i32, meta_ptr: [*]const u8, meta_len: i32) i32;
pub extern "antseed_rt" fn respond_bytes(status: i32, hdr_ptr: [*]const u8, hdr_len: i32, body_ptr: [*]const u8, body_len: i32) i32;
pub extern "antseed_rt" fn respond_error(http_status: i32, error_code_enum: i32) i32;

pub const env_pass_through_exact: i32 = 0;
pub const env_prefix_augment: i32 = 1;

pub const op_envelope_wrap: i32 = 1;
pub const op_pii_redact: i32 = 2;

pub const err_upstream_error: i32 = 2;
pub const err_invalid_request: i32 = 4;

const err_upstream_tls: i32 = -20; // -20 and below: the stream sink is already locked

// ---------------------------------------------------------------------------
// Scratch memory
// ---------------------------------------------------------------------------

var meta_buf: [8192]u8 = undefined;
var info_buf: [1024]u8 = undefined;
pub var env_buf: [8192]u8 = undefined;

const page_size = 65536;

/// Fresh zeroed pages above the initial memory, for buffers too big for .bss.
pub fn growScratch(bytes: usize) ?[]u8 {
    const pages = (bytes + page_size - 1) / page_size;
    const prev = @wasmMemoryGrow(0, pages);
    if (prev < 0) return null;
    const base: [*]u8 = @ptrFromInt(@as(usize, @intCast(prev)) * page_size);
    return base[0..bytes];
}

pub fn len32(bytes: []const u8) i32 {
    return @intCast(bytes.len);
}

// ---------------------------------------------------------------------------
// JSON reading. String values are returned still escaped, so they can be
// copied into another JSON document verbatim.
// ---------------------------------------------------------------------------

fn skipWs(json: []const u8, start: usize) usize {
    var i = start;
    while (i < json.len) : (i += 1) {
        switch (json[i]) {
            ' ', '\t', '\r', '\n' => {},
            else => break,
        }
    }
    return i;
}

/// `start` is at the opening quote; returns the index after the closing one.
fn skipString(json: []const u8, start: usize) ?usize {
    var i = start + 1;
    while (i < json.len) : (i += 1) {
        switch (json[i]) {
            '\\' => i += 1,
            '"' => return i + 1,
            else => {},
        }
    }
    return null;
}

fn skipValue(json: []const u8, start: usize) ?usize {
    if (start >= json.len) return null;
    switch (json[start]) {
        '"' => return skipString(json, start),
        '{', '[' => {
            var depth: usize = 0;
            var i = start;
            while (i < json.len) {
                switch (json[i]) {
                    '"' => {
                        i = skipString(json, i) orelse return null;
                        continue;
                    },
                    '{', '[' => depth += 1,
                    '}', ']' => {
                        depth -= 1;
                        if (depth == 0) return i + 1;
                    },
                    else => {},
                }
                i += 1;
            }
            return null;
        },
        else => {
            var i = start;
            while (i < json.len) : (i += 1) {
                switch (json[i]) {
                    ',', '}', ']', ' ', '\t', '\r', '\n' => break,
                    else => {},
                }
            }
            return if (i == start) null else i;
        },
    }
}

fn hex4(digits: []const u8) ?u21 {
    if (digits.len < 4) return null;
    var out: u21 = 0;
    for (digits[0..4]) |c| {
        const digit: u21 = switch (c) {
            '0'...'9' => c - '0',
            'a'...'f' => c - 'a' + 10,
            'A'...'F' => c - 'A' + 10,
            else => return null,
        };
        out = out * 16 + digit;
    }
    return out;
}

/// Whether the escaped inner text of a JSON string denotes exactly `plain`.
/// The host's parser unescapes keys, so `"mo\u0064el"` is `model` for it and has
/// to be the same here. Decodes in place and stops at the first difference, so
/// it needs no buffer and does at most `plain.len` steps.
pub fn jsonTextEql(escaped: []const u8, plain: []const u8) bool {
    var i: usize = 0;
    var matched: usize = 0;
    while (i < escaped.len) {
        var utf8: [4]u8 = undefined;
        var n: usize = 1;
        if (escaped[i] != '\\') {
            utf8[0] = escaped[i];
            i += 1;
        } else {
            if (i + 1 >= escaped.len) return false;
            const kind = escaped[i + 1];
            i += 2;
            switch (kind) {
                '"', '\\', '/' => utf8[0] = kind,
                'b' => utf8[0] = 8,
                'f' => utf8[0] = 12,
                'n' => utf8[0] = '\n',
                'r' => utf8[0] = '\r',
                't' => utf8[0] = '\t',
                'u' => {
                    var code = hex4(escaped[i..]) orelse return false;
                    i += 4;
                    if (code >= 0xD800 and code <= 0xDBFF) { // first half of a surrogate pair
                        if (escaped.len - i < 6 or escaped[i] != '\\' or escaped[i + 1] != 'u') return false;
                        const low = hex4(escaped[i + 2 ..]) orelse return false;
                        if (low < 0xDC00 or low > 0xDFFF) return false;
                        code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00);
                        i += 6;
                    }
                    n = std.unicode.utf8Encode(code, &utf8) catch return false; // refuses a lone second half
                },
                else => return false,
            }
        }
        if (plain.len - matched < n or !std.mem.eql(u8, utf8[0..n], plain[matched..][0..n])) return false;
        matched += n;
    }
    return matched == plain.len;
}

/// Iterates the members of a JSON object; ends early on malformed input.
pub const ObjectIter = struct {
    json: []const u8,
    pos: usize,

    /// `key` is still escaped; compare it with `jsonTextEql`.
    pub const Member = struct { key: []const u8, value: []const u8 };

    pub fn init(json: []const u8) ObjectIter {
        const start = skipWs(json, 0);
        const ok = start < json.len and json[start] == '{';
        return .{ .json = json, .pos = if (ok) start + 1 else json.len };
    }

    pub fn next(self: *ObjectIter) ?Member {
        const json = self.json;
        const key_start = skipWs(json, self.pos);
        if (key_start >= json.len or json[key_start] != '"') return null;
        const key_end = skipString(json, key_start) orelse return null;
        const colon = skipWs(json, key_end);
        if (colon >= json.len or json[colon] != ':') return null;
        const value_start = skipWs(json, colon + 1);
        const value_end = skipValue(json, value_start) orelse return null;
        const after = skipWs(json, value_end);
        self.pos = if (after < json.len and json[after] == ',') after + 1 else json.len;
        return .{ .key = json[key_start + 1 .. key_end - 1], .value = json[value_start..value_end] };
    }
};

/// Raw value of `key` in the object `json`. Nested objects are not searched.
pub fn getValue(json: []const u8, key: []const u8) ?[]const u8 {
    var it = ObjectIter.init(json);
    while (it.next()) |member| {
        if (jsonTextEql(member.key, key)) return member.value;
    }
    return null;
}

/// Iterates the raw elements of a JSON array.
pub const ArrayIter = struct {
    json: []const u8,
    pos: usize,

    pub fn init(json: []const u8) ArrayIter {
        const ok = json.len > 0 and json[0] == '[';
        return .{ .json = json, .pos = if (ok) 1 else json.len };
    }

    pub fn next(self: *ArrayIter) ?[]const u8 {
        const start = skipWs(self.json, self.pos);
        const end = skipValue(self.json, start) orelse return null;
        self.pos = skipWs(self.json, end);
        if (self.pos < self.json.len and self.json[self.pos] == ',') self.pos += 1;
        return self.json[start..end];
    }
};

/// Escaped inner text of a non-empty string value.
pub fn getString(json: []const u8, key: []const u8) ?[]const u8 {
    const value = getValue(json, key) orelse return null;
    if (value.len <= 2 or value[0] != '"') return null;
    return value[1 .. value.len - 1];
}

pub fn getBool(json: []const u8, key: []const u8) bool {
    const value = getValue(json, key) orelse return false;
    return std.mem.eql(u8, value, "true");
}

pub fn getUint(json: []const u8, key: []const u8) ?u32 {
    const value = getValue(json, key) orelse return null;
    if (value.len > 9) return null;
    var out: u32 = 0;
    for (value) |c| {
        if (c < '0' or c > '9') return null;
        out = out * 10 + (c - '0');
    }
    return out;
}

// ---------------------------------------------------------------------------
// JSON writing
// ---------------------------------------------------------------------------

/// Bounded writer. Overflow is sticky and turns `finish` into null, so a
/// truncated document can never be sent.
pub const Writer = struct {
    buf: []u8,
    len: usize = 0,
    overflow: bool = false,

    pub fn raw(self: *Writer, bytes: []const u8) void {
        if (self.overflow or bytes.len > self.buf.len - self.len) {
            self.overflow = true;
            return;
        }
        @memcpy(self.buf[self.len..][0..bytes.len], bytes);
        self.len += bytes.len;
    }

    /// Escapes raw UTF-8 text for use inside a JSON string.
    pub fn escaped(self: *Writer, text: []const u8) void {
        const hex = "0123456789abcdef";
        for (text) |c| {
            switch (c) {
                '"' => self.raw("\\\""),
                '\\' => self.raw("\\\\"),
                '\n' => self.raw("\\n"),
                '\r' => self.raw("\\r"),
                '\t' => self.raw("\\t"),
                0...8, 11, 12, 14...31 => {
                    const seq = [6]u8{ '\\', 'u', '0', '0', hex[c >> 4], hex[c & 15] };
                    self.raw(&seq);
                },
                else => self.raw(&[1]u8{c}),
            }
        }
    }

    pub fn finish(self: *const Writer) ?[]const u8 {
        return if (self.overflow) null else self.buf[0..self.len];
    }
};

// ---------------------------------------------------------------------------
// Request flow shared by the guests
// ---------------------------------------------------------------------------

pub fn readMeta() ?[]const u8 {
    const n = req_meta(&meta_buf, meta_buf.len);
    return if (n > 0) meta_buf[0..@intCast(n)] else null;
}

/// Reads an asset into `out`. Empty when absent; cut at a UTF-8 boundary when
/// it does not fit.
pub fn readAsset(asset_id: i32, out: []u8) []const u8 {
    var len: usize = 0;
    while (len < out.len) {
        const n = asset_read(asset_id, @intCast(len), out[len..].ptr, @intCast(out.len - len));
        if (n <= 0) return out[0..len];
        len += @intCast(n);
    }
    var probe: [1]u8 = undefined;
    if (asset_read(asset_id, @intCast(len), &probe, 1) == 1 and probe[0] & 0xC0 == 0x80) {
        while (len > 0 and out[len - 1] & 0xC0 == 0x80) len -= 1;
        if (len > 0) len -= 1; // the lead byte of the split sequence
    }
    return out[0..len];
}

/// `{"upstreamId":"...","targetModel":"..."}`; both arguments already escaped.
pub fn passThroughEnvelope(upstream_id: []const u8, model: []const u8) ?[]const u8 {
    var w = Writer{ .buf = &env_buf };
    w.raw("{\"upstreamId\":\"");
    w.raw(upstream_id);
    w.raw("\",\"targetModel\":\"");
    w.raw(model);
    w.raw("\"}");
    return w.finish();
}

pub fn handleInfo(handle: i32) ?[]const u8 {
    const n = upstream_handle_info(handle, &info_buf, info_buf.len);
    return if (n > 0) info_buf[0..@intCast(n)] else null;
}

pub fn httpStatus(handle: i32) u32 {
    const info = handleInfo(handle) orelse return 0;
    return getUint(info, "httpStatus") orelse 0;
}

pub fn isRetryable(status: u32) bool {
    return status == 429 or status >= 500;
}

/// Buffered sealed call with one retry on 429/5xx. Returns a handle whose
/// status is 200, or null.
pub fn callSealedWithRetry(env: []const u8, env_mode: i32) ?i32 {
    var attempt: u32 = 0;
    while (attempt < 2) : (attempt += 1) {
        const handle = upstream_call_sealed(0, env.ptr, len32(env), env_mode);
        if (handle < 0) return null;
        const status = httpStatus(handle);
        if (status == 200) return handle;
        if (!isRetryable(status)) return null;
    }
    return null;
}

pub fn failUpstream() i32 {
    return respond_error(502, err_upstream_error);
}

pub fn failRequest() i32 {
    return respond_error(400, err_invalid_request);
}

/// Streams the upstream response. The host answers with -20 or lower once the
/// sink is locked; only earlier rejections still allow an error response.
pub fn streamToBuyer(env: []const u8, env_mode: i32) i32 {
    const rc = upstream_stream_to_buyer(0, env.ptr, len32(env), env_mode);
    if (rc < 0 and rc > err_upstream_tls) return failUpstream();
    return 0;
}

pub fn respondVerbatim(handle: ?i32) i32 {
    const h = handle orelse return failUpstream();
    if (respond_from_handle(h) < 0) return failUpstream();
    return 0;
}
