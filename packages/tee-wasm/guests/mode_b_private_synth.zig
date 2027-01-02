//! mode_b_private_transformed: reads an inspectable upstream response and emits
//! its own document around the unchanged response text. The upstream's response
//! shape is kept, so buyers parse it like a plain API response.

const abi = @import("abi.zig");

const headers = "{\"content-type\":\"application/json\"}";
const annotation = ",\"providerAnnotation\":\"private-agent-v1\"";

// Parsing costs fuel per byte; this size stays well inside the Mode B budget.
const max_body_bytes = 512 * 1024;
const wrapper_bytes = 4096;

/// The top-level response fields in use, collected in one pass over the body.
const Response = struct {
    content: ?[]const u8 = null, // Anthropic messages
    choices: ?[]const u8 = null, // OpenAI chat completions
    output: ?[]const u8 = null, // OpenAI responses
    id: ?[]const u8 = null,
    model: ?[]const u8 = null,
    stop_reason: ?[]const u8 = null,
    usage: ?[]const u8 = null,

    fn parse(body: []const u8) Response {
        var out = Response{};
        var it = abi.ObjectIter.init(body);
        while (it.next()) |member| {
            inline for (.{ "content", "choices", "output", "id", "model", "stop_reason", "usage" }) |name| {
                if (abi.jsonTextEql(member.key, name)) @field(out, name) = member.value;
            }
        }
        return out;
    }
};

/// Appends the escaped `text` of every block whose type is `block_type`.
fn writeBlocks(w: *abi.Writer, blocks: []const u8, block_type: []const u8) void {
    var it = abi.ArrayIter.init(blocks);
    while (it.next()) |block| {
        const t = abi.getString(block, "type") orelse continue;
        if (!abi.jsonTextEql(t, block_type)) continue;
        if (abi.getString(block, "text")) |text| w.raw(text);
    }
}

fn writeChatText(w: *abi.Writer, choices: []const u8) void {
    var it = abi.ArrayIter.init(choices);
    const choice = it.next() orelse return;
    const message = abi.getValue(choice, "message") orelse return;
    if (abi.getString(message, "content")) |text| w.raw(text);
}

fn writeOutputText(w: *abi.Writer, output: []const u8) void {
    var it = abi.ArrayIter.init(output);
    while (it.next()) |item| {
        if (abi.getValue(item, "content")) |blocks| writeBlocks(w, blocks, "output_text");
    }
}

fn writeField(w: *abi.Writer, comptime key: []const u8, value: []const u8) void {
    w.raw(",\"" ++ key ++ "\":");
    w.raw(value);
}

/// False when the body has none of the known shapes.
fn synthesize(w: *abi.Writer, response: Response) bool {
    if (response.content) |blocks| {
        w.raw("{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"");
        writeBlocks(w, blocks, "text");
        w.raw("\"}]");
        if (response.stop_reason) |reason| writeField(w, "stop_reason", reason);
    } else if (response.choices) |choices| {
        w.raw("{\"object\":\"chat.completion\",\"choices\":[{\"index\":0,\"finish_reason\":\"stop\",\"message\":{\"role\":\"assistant\",\"content\":\"");
        writeChatText(w, choices);
        w.raw("\"}}]");
    } else if (response.output) |output| {
        w.raw("{\"object\":\"response\",\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"");
        writeOutputText(w, output);
        w.raw("\"}]}]");
    } else return false;
    if (response.id) |id| writeField(w, "id", id);
    if (response.model) |model| writeField(w, "model", model);
    if (response.usage) |usage| writeField(w, "usage", usage);
    w.raw(annotation);
    w.raw("}");
    return true;
}

fn readBody(handle: i32, out: []u8) ?[]const u8 {
    var len: usize = 0;
    while (len < out.len) {
        const n = abi.upstream_read_body(handle, @intCast(len), out[len..].ptr, @intCast(out.len - len));
        if (n < 0) return null;
        if (n == 0) break;
        len += @intCast(n);
    }
    return out[0..len];
}

export fn antseed_handle_request() i32 {
    const meta = abi.readMeta() orelse return abi.failRequest();
    const model = abi.getString(meta, "model") orelse return abi.failRequest();
    const upstream_id = abi.getString(meta, "upstreamId") orelse "anthropic";
    const env = abi.passThroughEnvelope(upstream_id, model) orelse return abi.failRequest();

    const handle = abi.upstream_call_inspectable(0, env.ptr, abi.len32(env), abi.env_pass_through_exact);
    if (handle < 0) return abi.failUpstream();
    const info = abi.handleInfo(handle) orelse return abi.failUpstream();
    if ((abi.getUint(info, "httpStatus") orelse 0) != 200) return abi.failUpstream();
    const body_bytes = abi.getUint(info, "bodyBytes") orelse return abi.failUpstream();
    if (body_bytes == 0 or body_bytes > max_body_bytes) return abi.failUpstream();

    // The output reuses only parts of the body, so body size + wrapper bounds it.
    const scratch = abi.growScratch(2 * body_bytes + wrapper_bytes) orelse return abi.failUpstream();
    const body = readBody(handle, scratch[0..body_bytes]) orelse return abi.failUpstream();

    var w = abi.Writer{ .buf = scratch[body_bytes..] };
    if (!synthesize(&w, Response.parse(body))) return abi.failUpstream();
    const out = w.finish() orelse return abi.failUpstream();
    const rc = abi.respond_bytes(200, headers, headers.len, out.ptr, abi.len32(out));
    return if (rc < 0) abi.failUpstream() else 0;
}
