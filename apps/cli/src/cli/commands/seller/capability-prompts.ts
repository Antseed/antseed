import chalk from 'chalk';
import {
  SERVICE_CAPABILITY_MODALITIES,
  validateServiceCapabilityFields,
  type ServiceCapabilities,
  type ServiceCapabilityModality,
} from '@antseed/node';
import { parseServiceCapabilitiesInput } from '../../../config/service-metadata.js';

export type Prompt = { question(query: string): Promise<string> };

const MODALITY_HINT = SERVICE_CAPABILITY_MODALITIES.join(', ');

/** Asks `query` until `read` takes the trimmed answer (a blank one included), saying each time why it didn't. */
export async function askUntil<T>(rl: Prompt, query: string, read: (answer: string) => { value: T } | { problem: string }): Promise<T> {
  for (;;) {
    const result = read((await rl.question(query)).trim());
    if ('value' in result) return result.value;
    console.log(chalk.yellow(`  ${result.problem}`));
  }
}

/** `askUntil` for an optional field: a blank answer skips it. */
function askUntilValid<T>(
  rl: Prompt,
  query: string,
  parse: (raw: string) => { value: T } | { problem: string },
): Promise<T | undefined> {
  return askUntil<T | undefined>(rl, query, (raw) => raw ? parse(raw) : { value: undefined });
}

function parseTokenCount(field: 'contextWindow' | 'maxPromptTokens' | 'maxOutputTokens'): (raw: string) => { value: number } | { problem: string } {
  return (raw) => {
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0) {
      return { problem: 'Enter a positive integer, or press enter to skip.' };
    }
    const candidate: ServiceCapabilities = { [field]: value };
    const errors = validateServiceCapabilityFields(candidate);
    if (errors.length > 0) return { problem: errors.join('; ') };
    return { value };
  };
}

function parseYesNo(raw: string): { value: boolean } | { problem: string } {
  const normalized = raw.toLowerCase();
  if (normalized === 'y' || normalized === 'yes') return { value: true };
  if (normalized === 'n' || normalized === 'no') return { value: false };
  return { problem: 'Enter y or n, or press enter to leave unknown.' };
}

function splitCsv(raw: string): string[] {
  return raw.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
}

function parseModalities(field: 'inputs' | 'outputs'): (raw: string) => { value: ServiceCapabilityModality[] } | { problem: string } {
  return (raw) => {
    const modalities = splitCsv(raw) as ServiceCapabilityModality[];
    if (modalities.length === 0) return { problem: 'Enter at least one value, or press enter to skip.' };
    const candidate: ServiceCapabilities = field === 'inputs' ? { inputs: modalities } : { outputs: modalities };
    const errors = validateServiceCapabilityFields(candidate);
    if (errors.length > 0) return { problem: errors.join('; ') };
    return { value: modalities };
  };
}

function parseSupportedParameters(raw: string): { value: string[] } | { problem: string } {
  const parameters = splitCsv(raw);
  if (parameters.length === 0) return { problem: 'Enter at least one value, or press enter to skip.' };
  const errors = validateServiceCapabilityFields({ supportedParameters: parameters });
  if (errors.length > 0) return { problem: errors.join('; ') };
  return { value: parameters };
}

function parseQuantization(raw: string): { value: string } | { problem: string } {
  const quantization = raw.trim().toLowerCase();
  const errors = validateServiceCapabilityFields({ quantization });
  if (errors.length > 0) return { problem: errors.join('; ') };
  return { value: quantization };
}

/** Which question set the guided flow asks; derived from the service's protocol. */
export type ServiceKind = 'text' | 'image' | 'video';

/**
 * Guided per-field capability prompts for the seller setup wizard: asks one
 * question per capability, skips anything left empty (absent means unknown),
 * and assembles the validated `capabilities` object. The question set depends
 * on the service kind — image services skip the token-limit and text-feature
 * questions and get image-parameter hints instead, and video services are asked
 * only for their inputs, since their plugin announces the rest. Answering the opening
 * question with a pasted JSON object (starting with `{`) keeps the previous
 * paste-the-JSON path working.
 */
export async function promptServiceCapabilities(rl: Prompt, kind: ServiceKind = 'text'): Promise<ServiceCapabilities | undefined> {
  const opening = (await rl.question('Configure capabilities? (y/N, or paste JSON): ')).trim();
  if (opening.startsWith('{')) {
    return parseServiceCapabilitiesInput(opening);
  }
  if (opening.toLowerCase() !== 'y' && opening.toLowerCase() !== 'yes') {
    return undefined;
  }

  console.log(chalk.gray('  Press enter to skip any field — omitted fields announce as "unknown".'));
  const caps: ServiceCapabilities = {};
  if (kind === 'video') {
    // What the plugin announces (outputs, the request parameters its models take) would be replaced by an answer here.
    console.log(chalk.gray('  Video service: its plugin announces the video output and each model\'s request parameters; paste JSON to replace them.'));
    const inputs = await askUntilValid(
      rl,
      '  Input modalities (comma-separated; "text" for text to video, "text,image" with frames or reference images, add "video" or "audio" for references): ',
      parseModalities('inputs'),
    );
    if (inputs !== undefined) caps.inputs = inputs;
  } else if (kind === 'image') {
    console.log(chalk.gray('  Image service: outputs ["image"] is announced automatically.'));
    const inputs = await askUntilValid(
      rl,
      '  Input modalities (comma-separated; "text" for generation only, "text,image" if the upstream supports edits): ',
      parseModalities('inputs'),
    );
    if (inputs !== undefined) caps.inputs = inputs;
    const supportedParameters = await askUntilValid(
      rl,
      '  Supported request parameters (comma-separated snake_case, e.g. background,output_format,quality,size): ',
      parseSupportedParameters,
    );
    if (supportedParameters !== undefined) caps.supportedParameters = supportedParameters;
  } else {
    const contextWindow = await askUntilValid(rl, '  Context window (tokens): ', parseTokenCount('contextWindow'));
    if (contextWindow !== undefined) caps.contextWindow = contextWindow;
    const maxPromptTokens = await askUntilValid(rl, '  Max prompt tokens accepted (optional, e.g. a free/limited tier; usually skip): ', parseTokenCount('maxPromptTokens'));
    if (maxPromptTokens !== undefined) caps.maxPromptTokens = maxPromptTokens;
    const maxOutputTokens = await askUntilValid(rl, '  Max output tokens: ', parseTokenCount('maxOutputTokens'));
    if (maxOutputTokens !== undefined) caps.maxOutputTokens = maxOutputTokens;
    const quantization = await askUntilValid(rl, '  Quantization (optional, e.g. bf16, fp8, int4, q4_k_m; usually skip): ', parseQuantization);
    if (quantization !== undefined) caps.quantization = quantization;
    const inputs = await askUntilValid(rl, `  Input modalities (comma-separated: ${MODALITY_HINT}): `, parseModalities('inputs'));
    if (inputs !== undefined) caps.inputs = inputs;
    const outputs = await askUntilValid(
      rl,
      `  Output modalities (comma-separated: ${MODALITY_HINT}; usually skip — set e.g. "text,image" for chat models that also generate images): `,
      parseModalities('outputs'),
    );
    if (outputs !== undefined) caps.outputs = outputs;
    const reasoning = await askUntilValid(rl, '  Supports reasoning / extended thinking? (y/n): ', parseYesNo);
    if (reasoning !== undefined) caps.reasoning = reasoning;
    const toolUse = await askUntilValid(rl, '  Supports tool use / function calling? (y/n): ', parseYesNo);
    if (toolUse !== undefined) caps.toolUse = toolUse;
    const structuredOutput = await askUntilValid(rl, '  Supports structured output / JSON schema? (y/n): ', parseYesNo);
    if (structuredOutput !== undefined) caps.structuredOutput = structuredOutput;
    const supportedParameters = await askUntilValid(
      rl,
      '  Extra supported request parameters (comma-separated snake_case, e.g. seed,logprobs): ',
      parseSupportedParameters,
    );
    if (supportedParameters !== undefined) caps.supportedParameters = supportedParameters;
  }

  if (Object.keys(caps).length === 0) {
    return undefined;
  }
  console.log(chalk.gray(`  Capabilities: ${JSON.stringify(caps)}`));
  return caps;
}
