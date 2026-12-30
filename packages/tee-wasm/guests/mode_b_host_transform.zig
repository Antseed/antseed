//! mode_b_private_verbatim: the guest never sees the response; it only selects
//! one of the host's audited transforms for the sealed handle.
//! Asset 0 is an optional knowledge base; asset 1 selects the transform op
//! ("1" or "2"; "1" when absent). The seller sealed it, so no request can change it.

const abi = @import("abi.zig");

const max_rag_bytes = 32768;
const max_env_bytes = 224 * 1024;

const wrap_meta =
    \\{"schemaVersion":1,"routeClass":"balanced","guardrailVerdict":"pass","confidenceBps":9200,"citations":[{"docId":"kb/policy-v1","chunkIndex":0,"scoreBps":9500}]}
;

fn selectOp() i32 {
    var configured: [1]u8 = undefined;
    const asset = abi.readAsset(1, &configured);
    return if (asset.len == 1 and asset[0] == '2') abi.op_pii_redact else abi.op_envelope_wrap;
}

export fn antseed_handle_request() i32 {
    const meta = abi.readMeta() orelse return abi.failRequest();
    const model = abi.getString(meta, "model") orelse return abi.failRequest();
    const upstream_id = abi.getString(meta, "upstreamId") orelse "anthropic";
    const op = selectOp();

    const scratch = abi.growScratch(max_rag_bytes + max_env_bytes) orelse return abi.failUpstream();
    const rag = abi.readAsset(0, scratch[0..max_rag_bytes]);

    var w = abi.Writer{ .buf = scratch[max_rag_bytes..] };
    w.raw("{\"upstreamId\":\"");
    w.raw(upstream_id);
    w.raw("\",\"targetModel\":\"");
    w.raw(model);
    w.raw("\"");
    if (rag.len > 0) {
        w.raw(",\"ragBlocks\":[{\"source\":\"sealed_kb\",\"content\":\"");
        w.escaped(rag);
        w.raw("\"}]");
    }
    w.raw("}");
    const env = w.finish() orelse return abi.failUpstream();

    const handle = abi.callSealedWithRetry(env, abi.env_prefix_augment) orelse return abi.failUpstream();
    const rc = if (op == abi.op_pii_redact)
        abi.respond_transform_handle(handle, op, wrap_meta.ptr, 0) // pii-redact-v1 takes no metadata
    else
        abi.respond_transform_handle(handle, op, wrap_meta.ptr, wrap_meta.len);
    return if (rc < 0) abi.failUpstream() else 0;
}
