//! mode_a_open_reseller: forwards the buyer request untouched and returns the
//! upstream response verbatim, streamed or buffered.

const abi = @import("abi.zig");

export fn antseed_handle_request() i32 {
    const meta = abi.readMeta() orelse return abi.failRequest();
    const model = abi.getString(meta, "model") orelse return abi.failRequest();
    const upstream_id = abi.getString(meta, "upstreamId") orelse "anthropic";
    const env = abi.passThroughEnvelope(upstream_id, model) orelse return abi.failRequest();

    if (abi.getBool(meta, "stream")) {
        return abi.streamToBuyer(env, abi.env_pass_through_exact);
    }
    return abi.respondVerbatim(abi.callSealedWithRetry(env, abi.env_pass_through_exact));
}
