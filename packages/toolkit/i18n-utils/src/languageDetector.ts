class I18CLILanguageDetector {
  private formatShellLocale(rawLC?: string): string {
    if (rawLC == null || rawLC === '') {
      return '';
    }

    const separator = rawLC.search(/[:._-]/);
    const LC = separator === -1 ? rawLC : rawLC.slice(0, separator);

    if (LC === 'C') {
      return '';
    }

    return LC;
  }

  detect() {
    const env = (
      globalThis as {
        process?: {
          env?: Record<string, string | undefined>;
        };
      }
    ).process?.env;
    const shellLocale =
      env?.['LC_ALL'] ??
      env?.['LC_MESSAGES'] ??
      env?.['LANG'] ??
      env?.['LANGUAGE'] ??
      Intl.DateTimeFormat().resolvedOptions().locale;

    return this.formatShellLocale(shellLocale);
  }
}

export { I18CLILanguageDetector };

export function getLocaleLanguage() {
  const detector = new I18CLILanguageDetector();
  return detector.detect();
}
