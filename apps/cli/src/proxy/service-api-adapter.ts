export {
  createSchemaCompatibilityChecker,
  createStreamingAdapter,
  detectRequestServiceApiProtocol,
  extractRequestBodyFields,
  inferProviderDefaultServiceApiProtocols,
  isNativeVideoProtocol,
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
  SchemaProblem,
  ServiceApiProtocol,
  StreamingResponseAdapter,
  StreamingResponseOutcome,
  TargetProtocolSelection,
} from '@antseed/api-adapter'
