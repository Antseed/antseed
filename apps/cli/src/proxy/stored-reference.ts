/**
 * What a Responses request uses that an upstream stored: an earlier response, a
 * conversation, an item, a file, a container, a tool's resource or a prompt.
 */

/** By which field a Responses request continues what its seller stored, and the response it names, if it names one. */
export type StoredContinuation = { field: 'previous_response_id'; responseId: string } | { field: 'conversation'; responseId: null }

/** Set for a Responses request that holds only the new turn itself; null for any other request. */
export function storedContinuation(body: Record<string, unknown> | null): StoredContinuation | null {
  const responseId = body?.['previous_response_id']
  if (typeof responseId === 'string' && responseId) return { field: 'previous_response_id', responseId }
  return body?.['conversation'] ? { field: 'conversation', responseId: null } : null
}

/**
 * Whether an item of a Responses `input` names something stored instead of being
 * sent whole: an `item_reference`, whose type may be left out, a generated
 * image without its data, an item with a stored file or container in it, or a
 * list of tools found by a search with one that uses something stored. The only other
 * item that may leave out its type is a message, which has a role and content.
 * What is no item at all counts too: nothing tells what an upstream makes of it.
 */
function isStoredItem(item: unknown): boolean {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return true
  const { type, id, role, content, result, tools } = item as Record<string, unknown>
  if (type != null && typeof type !== 'string') return true
  const namesItem = type
    ? type === 'item_reference' || (type === 'image_generation_call' && (typeof result !== 'string' || !result))
    : id != null && (typeof role !== 'string' || !role || content == null)
  if (namesItem) return true
  // The tools a search found are read as a request's own `tools` are: what a client's tool says is its own.
  return type === 'tool_search_output' ? namesFile({ ...item, tools: null }) || namesResource(tools, 0, true) : namesFile(item)
}

/** Deeper than any input item goes. */
const MAX_ITEM_DEPTH = 100
/** Annotations that say which file an answer cites; the text itself is sent whole, and nothing is read from the file. */
const FILE_CITATIONS = new Set<unknown>(['file_citation', 'container_file_citation', 'file_path'])

/** A tool that makes its own container may go on in the one an earlier call names, so that is no less stored than a file. */
const ITEM_ID_FIELDS = new Set(['file_id', 'container_id'])

/**
 * What the `file_id` or `container_id` of an object is: a `file` to read; the `source` of a text
 * that is sent whole, from which nothing is read, as in the `result` of a file
 * search, whose `attributes` are the client's own; or one of the `fields` a
 * JSON Schema describes.
 */
type FileIdMeaning = 'file' | 'source' | 'result' | 'fields'

/** Whether the entries of a list can be the sources of a text: the citations of an answer, and the results of a file search that is done. */
function listsSources({ type, status }: Record<string, unknown>, name: string, depth: number): boolean {
  return (name === 'annotations' && type === 'output_text')
    || (name === 'results' && depth === 0 && type === 'file_search_call' && status === 'completed')
}

function entryMeaning(entry: unknown, list: string): FileIdMeaning {
  const { type, text } = (entry ?? {}) as Record<string, unknown>
  if (list === 'annotations') return FILE_CITATIONS.has(type) ? 'source' : 'file'
  return type === undefined && typeof text === 'string' ? 'result' : 'file'
}

/**
 * Whether `value` names a file or container an upstream stored: a `file_id` at
 * any depth, as in a file or image of a message's content or of a tool's
 * output, or a `container_id`, as in a code interpreter's call. What is nested
 * too deep to read counts too.
 */
function namesFile(value: unknown, depth = 0, fileId: FileIdMeaning = 'file'): boolean {
  if (!value || typeof value !== 'object') return false
  if (depth > MAX_ITEM_DEPTH) return true
  if (Array.isArray(value)) return value.some((entry) => namesFile(entry, depth + 1))
  return Object.entries(value).some(([name, field]: [string, unknown]) => {
    const isId = ITEM_ID_FIELDS.has(name)
    if (isId && Array.isArray(field)) return true
    if (isId && typeof field !== 'object') return field !== '' && fileId !== 'source' && fileId !== 'result' && !(fileId === 'fields' && typeof field === 'boolean')
    if (Array.isArray(field) && listsSources(value as Record<string, unknown>, name, depth)) {
      return field.some((entry) => namesFile(entry, depth + 2, entryMeaning(entry, name)))
    }
    if (fileId === 'result' && name === 'attributes') return namesFile(field, depth + 1, 'source')
    return namesFile(field, depth + 1, name === 'properties' ? 'fields' : 'file')
  })
}

/** Tools that bring all they use: the client runs them, or a server the request names. Their fields are the client's own. */
const SELF_CONTAINED_TOOLS = new Set<unknown>(['function', 'custom', 'mcp'])
/** Fields of the tools an upstream runs itself that name what its account stored. */
const RESOURCE_FIELDS = new Set(['file_id', 'file_ids', 'vector_store_ids', 'container_id', 'skill_id'])

/**
 * Whether one of a request's `tools` uses what an upstream stored: a file, a
 * vector store, a container or a skill, at any depth. A `container` is an id
 * when it is text, and else says how to make one. What is nested too deep to
 * read counts too.
 */
function namesResource(value: unknown, depth: number, isTool: boolean): boolean {
  if (!value || typeof value !== 'object') return false
  if (depth > MAX_ITEM_DEPTH) return true
  if (Array.isArray(value)) return value.some((entry) => namesResource(entry, depth + 1, isTool))
  if (isTool && SELF_CONTAINED_TOOLS.has((value as Record<string, unknown>)['type'])) return false
  return Object.entries(value).some(([name, field]: [string, unknown]) => {
    const isId = RESOURCE_FIELDS.has(name) || (name === 'container' && typeof field === 'string')
    if (isId) return Array.isArray(field) ? field.length > 0 : Boolean(field)
    return namesResource(field, depth + 1, name === 'tools')
  })
}

/** Where a Responses request may name something stored; `body` when it can't be read. */
export type StoredReferenceField = 'body' | 'conversation' | 'input' | 'tools' | 'prompt' | 'previous_response_id'

/**
 * The field by which a Responses request may use what an upstream stored, or
 * null. Wider than `storedContinuation`, for a gateway whose keys share one
 * upstream account: any value counts, and so does a body or an input that
 * can't be read, which could name anything. `previous_response_id` only when
 * it is the only one: a key may use that one, for a response of its own.
 */
export function storedReference(body: Record<string, unknown> | null): StoredReferenceField | null {
  if (!body) return 'body'
  if (body['conversation']) return 'conversation'
  const input = body['input'] ?? ''
  if (Array.isArray(input) ? input.some(isStoredItem) : typeof input !== 'string') return 'input'
  if (namesResource(body['tools'], 0, true)) return 'tools'
  if ((body['prompt'] as { id?: unknown } | null | undefined)?.id) return 'prompt'
  return body['previous_response_id'] ? 'previous_response_id' : null
}
