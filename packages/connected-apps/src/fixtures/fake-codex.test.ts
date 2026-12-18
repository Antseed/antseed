/** A bundled model for the catalog builder, followed by the test's validation command. */
export function fakeCodexScript(validationCommand: string): string {
  return `#!/bin/sh
if [ "$3" = "--bundled" ]; then echo '{"models":[{"base_instructions":"be good","truncation_policy":{"mode":"tokens","limit":1}}]}'; exit 0; fi
${validationCommand}
`;
}
