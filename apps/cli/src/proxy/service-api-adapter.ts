export {
  createStreamingAdapter,
  detectRequestServiceApiProtocol,
  extractRequestBodyFields,
  inferProviderDefaultServiceApiProtocols,
  isNativeVideoProtocol,
  parseJsonObject,
  selectTargetProtocolForRequest,
  transformRequest,
  transformResponse,
  untranslatableRequest,
  withoutAdapterReasoningItems,
  withoutAdapterThinkingBlocks,
} from '@antseed/api-adapter'

export type {
  ServiceApiRequestTransformOptions,
  ServiceApiRequestTransformResult,
  ServiceApiResponseTransformOptions,
  ServiceApiStreamTransformOptions,
  SerializedHttpResponse,
  SerializedHttpResponseChunk,
  ServiceApiProtocol,
  StreamingResponseAdapter,
  TargetProtocolSelection,
  UntranslatableRequest,
  UntranslatableRequestOptions,
} from '@antseed/api-adapter'
