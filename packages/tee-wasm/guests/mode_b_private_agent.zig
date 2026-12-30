//! mode_b_private_verbatim: private system prefix + sealed knowledge base go
//! in front of the buyer prompt; the upstream response is returned verbatim.
//! Asset 0 is the knowledge base, asset 1 an optional system prefix.

const abi = @import("abi.zig");

const default_prefix = "Answer using the provided knowledge base when it is relevant.";

// The host's default injection limits; larger assets are cut to fit.
const max_rag_bytes = 32768;
const max_prefix_bytes = 8192;
const max_env_bytes = 256 * 1024;

export fn antseed_handle_request() i32 {
    const meta = abi.readMeta() orelse return abi.failRequest();
    const model = abi.getString(meta, "model") orelse return abi.failRequest();
    const upstream_id = abi.getString(meta, "upstreamId") orelse "anthropic";

    const scratch = abi.growScratch(max_rag_bytes + max_prefix_bytes + max_env_bytes) orelse
        return abi.failUpstream();
    const rag = abi.readAsset(0, scratch[0..max_rag_bytes]);
    const sealed_prefix = abi.readAsset(1, scratch[max_rag_bytes..][0..max_prefix_bytes]);
    const prefix = if (sealed_prefix.len > 0) sealed_prefix else default_prefix;

    var w = abi.Writer{ .buf = scratch[max_rag_bytes + max_prefix_bytes ..] };
    w.raw("{\"upstreamId\":\"");
    w.raw(upstream_id);
    w.raw("\",\"targetModel\":\"");
    w.raw(model);
    w.raw("\",\"systemPrefix\":\"");
    w.escaped(prefix);
    w.raw("\"");
    if (rag.len > 0) {
        w.raw(",\"ragBlocks\":[{\"source\":\"sealed_kb\",\"content\":\"");
        w.escaped(rag);
        w.raw("\"}]");
    }
    w.raw("}");
    const env = w.finish() orelse return abi.failUpstream();

    if (abi.getBool(meta, "stream")) return abi.streamToBuyer(env, abi.env_prefix_augment);
    return abi.respondVerbatim(abi.callSealedWithRetry(env, abi.env_prefix_augment));
}
