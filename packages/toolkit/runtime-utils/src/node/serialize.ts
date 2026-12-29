const SCRIPT_UNSAFE_CHARACTER = /[<>/\u2028\u2029]/gu;

export const serializeJson = (data: any) => {
  const serialized = JSON.stringify(data);

  if (typeof serialized !== 'string') {
    return String(serialized);
  }

  return serialized.replace(
    SCRIPT_UNSAFE_CHARACTER,
    character =>
      `\\u${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
  );
};
