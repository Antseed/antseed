//! mode_a_open_logic: primary upstream first, one failover to a second
//! upstream when the primary is unreachable, rate limited or failing.

const abi = @import("abi.zig");

export fn antseed_handle_request() i32 {
    const meta = abi.readMeta() orelse return abi.failRequest();
    const model = abi.getString(meta, "model") orelse return abi.failRequest();
    const primary = abi.getString(meta, "primaryUpstreamId") orelse "anthropic";
    const fallback = abi.getString(meta, "fallbackUpstreamId") orelse "openai";
    const fallback_model = abi.getString(meta, "fallbackModel") orelse model;

    const env0 = abi.passThroughEnvelope(primary, model) orelse return abi.failRequest();
    const h0 = abi.upstream_call_sealed(0, env0.ptr, abi.len32(env0), abi.env_pass_through_exact);
    if (h0 >= 0) {
        const status = abi.httpStatus(h0);
        if (status == 200) return abi.respondVerbatim(h0);
        // The request itself was refused; another upstream would refuse it too.
        if (!abi.isRetryable(status)) return abi.failUpstream();
    }

    const env1 = abi.passThroughEnvelope(fallback, fallback_model) orelse return abi.failRequest();
    const h1 = abi.upstream_call_sealed(1, env1.ptr, abi.len32(env1), abi.env_pass_through_exact);
    if (h1 >= 0 and abi.httpStatus(h1) == 200) return abi.respondVerbatim(h1);
    return abi.respond_error(503, abi.err_upstream_error);
}
