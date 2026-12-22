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
  untranslatableFormat,
  withoutAdapterReasoningItems,
  withoutAdapterThinkingBlocks,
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
