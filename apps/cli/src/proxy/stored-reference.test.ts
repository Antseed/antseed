import assert from 'node:assert/strict'
import test from 'node:test'
import { storedReference } from './stored-reference.js'

test('an input names something stored when a file id is anywhere in an item, however deep, and a citation or a tool\'s schema is none', () => {
  const named = (item: unknown): string | null => storedReference({ input: [{ role: 'user', content: 'Hi' }, item] })
  const file = { type: 'input_file', file_id: 'file-1' }
  const output = (value: unknown) => ({ type: 'function_call_output', call_id: 'call_1', output: value })
  const nested = (levels: number): unknown => Array.from({ length: levels }).reduce<unknown>((inner) => ({ inner }), 'text')
  const ran = (more: object) => ({ type: 'code_interpreter_call', id: 'ci_1', status: 'completed', code: 'print(1)', outputs: [{ type: 'logs', logs: '1' }], ...more })
  const searched = (result: unknown, more = {}) => ({ type: 'file_search_call', id: 'fs_1', status: 'completed', queries: ['title'], results: [result], ...more })
  const found = { file_id: 'file-1', filename: 'a.txt', score: 1, text: 'Title', attributes: { page: 1 } }
  const schema = (properties: unknown) => ({ type: 'tool_search_output', tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties } }] })
  const listed = (properties: unknown) => ({ type: 'mcp_list_tools', id: 'mcpl_1', server_label: 'files', tools: [{ name: 'read', input_schema: { type: 'object', properties } }] })
  const cite = (annotation: unknown, type = 'output_text') => ({ type: 'message', role: 'assistant', content: [{ type, text: 'See the plan.', annotations: [annotation] }] })

  for (const item of [
    { role: 'user', content: [{ type: 'input_text', text: 'Read it.' }, file] },
    { type: 'message', role: 'user', content: file },
    { role: 'user', content: [{ type: 'input_image', file_id: 'file-1', image_url: null }] },
    output([file]), output(file), output([{ type: 'input_image', file_id: 'file-1' }]), output([[{ parts: { file } }]]),
    { type: 'custom_tool_call_output', call_id: 'call_1', output: [file] },
    { type: 'computer_call_output', call_id: 'call_1', output: { type: 'computer_screenshot', file_id: 'file-1' } },
    output([{ type: 'input_file', file_id: 1 }]), output([{ type: 'input_file', file_id: ['file-1'] }]), output([{ type: 'input_file', file_id: { file_id: 'file-1' } }]),
    cite(file), cite({ type: 'file_citation', file_id: 'file-1' }, 'input_text'),
    // Only the citation's own id says where the text came from.
    cite({ type: 'file_citation', file_id: 'file-1', extra: file }), cite({ type: 'file_citation', file_id: 'file-1', extra: nested(110) }), cite({ type: 'file_citation', file_id: ['file-1'] }),
    // So for a result of a file search: one that has its text, in a search that is done.
    searched({ ...found, extra: [file] }), searched({ ...found, text: undefined }), searched({ ...found, type: 'input_file' }), searched([found]),
    searched(found, { status: 'in_progress' }), searched(found, { type: 'web_search_call' }), searched(found, { file_id: 'file-1' }), output(searched(found)),
    // The attributes of a result are the client's own, and nothing else in it is.
    searched({ ...found, attributes: { file } }), searched({ ...found, attributes: { container_id: ['cntr_1'] } }), searched({ ...found, extra: { container_id: 'cntr_1' } }),
    searched({ ...found, text: undefined, file_id: undefined, attributes: { container_id: 'cntr_1' } }), cite({ type: 'file_citation', file_id: 'file-1', attributes: { container_id: 'cntr_1' } }),
    listed({ file_id: 'file-1' }), listed({ container_id: 'cntr_1' }), { ...schema({}), extra: file }, output(schema({ file_id: 'file-1' })), output({ file_id: true }),
    // A container of an earlier call, which a tool that makes its own may go on in.
    ran({ container_id: 'cntr_1' }), ran({ container_id: 'cntr_1', container: { type: 'auto' } }), ran({ container_id: ['cntr_1'] }),
    { type: 'shell_call', call_id: 'call_1', action: { commands: ['ls'] }, environment: { type: 'container_reference', container_id: 'cntr_1' } },
    cite({ type: 'container_file_citation', container_id: 'cntr_1', extra: ran({ container_id: 'cntr_1' }) }),
  ]) assert.equal(named(item), 'input', JSON.stringify(item).slice(0, 200))
  // Too deep for `JSON.stringify` on a small stack, so it is not in the list above.
  assert.equal(named(output(nested(5_000))), 'input', 'nested too deep to read')

  for (const item of [
    { role: 'user', content: [{ type: 'input_file', filename: 'a.pdf', file_data: 'data:application/pdf;base64,AA==' }, { type: 'input_file', file_url: 'https://example.com/a.pdf' }] },
    { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==', file_id: null }, { type: 'input_image', image_url: 'https://example.com/a.png', file_id: '' }] },
    // Text, also when it looks like one.
    output(JSON.stringify([file])), { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{"file_id":"file-1"}' },
    cite({ type: 'file_citation', file_id: 'file-1', filename: 'plan.md', index: 3 }), cite({ type: 'container_file_citation', container_id: 'cntr_1', file_id: 'cfile_1' }), cite({ type: 'file_path', file_id: 'file-1', index: 0 }),
    { type: 'tool_search_output', tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: { file_id: { type: 'string' } }, required: ['file_id'] } }] },
    output([{ type: 'input_text', text: 'ok', extra: nested(20) }]),
    ran({}), ran({ container_id: null }), ran({ container_id: '', container: { type: 'auto' } }), schema({ container_id: true }), schema({ container_id: { type: 'string' } }),
    searched({ ...found, attributes: { container_id: 'warehouse-4', file_id: 'mine' } }), listed({ file_id: true, container_id: { type: 'string' } }),
    // A tool found by a search is the client's own, as one in `tools` is.
    schema({ file_id: 'file-1' }), schema({ container_id: 'cntr_1' }), schema({ file: { default: file } }),
    searched(found), searched(found, { results: [found, { ...found, file_id: 'file-2' }] }), searched(found, { results: null }), schema({ file_id: true }), schema({ file_id: false, path: { type: 'object', properties: { file_id: true } } }),
  ]) assert.equal(named(item), null, JSON.stringify(item))
})

test('a request names something stored when a tool the upstream runs, or its prompt, does; a client\'s own tools never do', () => {
  const byTool = (tool: unknown): string | null => storedReference({ input: 'Hi', tools: [{ type: 'web_search' }, tool] })
  const byFoundTool = (tool: unknown): string | null => storedReference({ input: [{ type: 'tool_search_output', call_id: 'call_1', tools: [tool] }] })
  const deep = Array.from({ length: 200 }).reduce<unknown>((inner) => ({ inner }), 'text')
  for (const tool of [
    { type: 'file_search', vector_store_ids: ['vs_1'] },
    { type: 'code_interpreter', container: 'cntr_1' }, { type: 'code_interpreter', container: { type: 'auto', file_ids: ['file-1'] } },
    { type: 'image_generation', input_image_mask: { file_id: 'file-1' } },
    { type: 'shell', environment: { type: 'container_reference', container_id: 'cntr_1' } }, { type: 'shell', environment: { type: 'container_auto', file_ids: ['file-1'] } },
    { type: 'shell', environment: { type: 'container_auto', skills: [{ type: 'skill_reference', skill_id: 'skill_1' }] } },
    { type: 'some_new_tool', source: [{ file_id: 'file-1' }] }, { vector_store_ids: ['vs_1'] },
    { type: 'namespace', name: 'crm', tools: [{ type: 'file_search', vector_store_ids: ['vs_1'] }] }, { type: 'web_search', filters: deep },
  ]) assert.deepEqual([byTool(tool), byFoundTool(tool)], ['tools', 'input'], JSON.stringify(tool).slice(0, 200))

  const parameters = { type: 'object', examples: [{ container_id: 'box-1', file_id: 'mine' }], properties: { file_id: { type: 'string' }, container_id: { type: 'string' }, container: { type: 'string', default: 'x' }, vector_store_ids: { type: 'array' } }, required: ['file_id'] }
  for (const tool of [
    { type: 'function', name: 'read', parameters }, { type: 'custom', name: 'patch', format: { type: 'text' } }, { type: 'namespace', name: 'crm', tools: [{ type: 'function', name: 'read', parameters }] },
    { type: 'mcp', server_label: 'files', server_url: 'https://example.com/mcp', headers: { container_id: 'mine' } }, { type: 'web_search', filters: { allowed_domains: ['example.com'] } },
    { type: 'code_interpreter', container: { type: 'auto', memory_limit: '4g' } }, { type: 'code_interpreter', container: { type: 'auto', file_ids: [] } },
    { type: 'image_generation', input_image_mask: { image_url: 'data:image/png;base64,AA==', file_id: null } },
    { type: 'shell', environment: { type: 'local', skills: [{ name: 'a', description: 'b', path: '/c' }] } }, { type: 'shell', environment: { type: 'container_auto' } },
  ]) assert.deepEqual([byTool(tool), byTool({ ...tool, description: 'a file_id' }), byFoundTool(tool)], [null, null, null], JSON.stringify(tool))

  assert.equal(storedReference({ input: 'Hi', prompt: { id: 'pmpt_1' } }), 'prompt')
  for (const prompt of [undefined, null, '', {}]) assert.equal(storedReference({ input: 'Hi', prompt, tools: null }), null)
  // Beside a response of the key's own too.
  assert.equal(storedReference({ input: 'Hi', previous_response_id: 'resp_1', tools: [{ type: 'file_search', vector_store_ids: ['vs_1'] }] }), 'tools')
})
