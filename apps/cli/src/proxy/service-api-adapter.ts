import { withoutAdapterReasoningItems, withoutAdapterThinkingBlocks, type SerializedHttpRequest, type ServiceApiProtocol } from '@antseed/api-adapter'

export {
  createStreamingAdapter,
  detectRequestServiceApiProtocol,
  errorEventStreamAsJson,
  extractRequestBodyFields,
  inferProviderDefaultServiceApiProtocols,
  isNativeVideoProtocol,
  selectTargetProtocolForRequest,
  transformRequest,
  transformResponse,
  transformResponseWithOutcome,
} from '@antseed/api-adapter'

export type {
  ServiceApiRequestTransformOptions,
  ServiceApiRequestTransformResult,
  ServiceApiResponseTransformOptions,
  ServiceApiResponseTransformResult,
  ServiceApiStreamTransformOptions,
  SerializedHttpResponse,
  SerializedHttpResponseChunk,
  ServiceApiProtocol,
  StreamingResponseAdapter,
  StreamingResponseOutcome,
  TargetProtocolSelection,
} from '@antseed/api-adapter'

/**
 * A request for a seller that speaks its protocol, without the reasoning the adapter made from a chat
 * seller's in earlier turns of the thread: a Responses seller cannot resolve those items, and a Messages
 * seller cannot verify the signature of those thinking blocks. Nothing else changes.
 */
export function withoutAdapterReasoning(request: SerializedHttpRequest, protocol: ServiceApiProtocol | null): SerializedHttpRequest {
  if (protocol === 'openai-responses') return withoutAdapterReasoningItems(request)
  if (protocol === 'anthropic-messages') return withoutAdapterThinkingBlocks(request)
  return request
}

/** Whether a translated request keeps the images inside tool results: only for a service that announces image input. A cached list can be malformed. */
export function takesToolResultImages(inputs: unknown): boolean {
  return Array.isArray(inputs) && inputs.includes('image')
}
