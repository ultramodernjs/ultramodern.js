export const CLI_INPUT_ERROR = 'ERR_ULTRAMODERN_CLI_INPUT';

export function invalidInput(message: string) {
  return Object.assign(new Error(message), { code: CLI_INPUT_ERROR } as const);
}
