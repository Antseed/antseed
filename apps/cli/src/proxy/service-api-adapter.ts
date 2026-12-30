export {
  createStreamingAdapter,
  detectRequestServiceApiProtocol,
  errorEventStreamAsJson,
  extractRequestBodyFields,
  inferProviderDefaultServiceApiProtocols,
  isNativeVideoProtocol,
  missingForcedFunctionRejection,
  selectTargetProtocolForRequest,
  transformRequest,
  transformResponse,
  transformResponseWithOutcome,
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
