import type {
  BackendOptions,
  BaseBackendOptions,
  BaseLocaleDetectionOptions,
  LocaleDetectionOptions,
} from './type';

export function getLocaleDetectionOptions(
  entryName: string,
  localeDetection: BaseLocaleDetectionOptions,
): BaseLocaleDetectionOptions {
  const config: LocaleDetectionOptions = localeDetection;
  if (!('localeDetectionByEntry' in config)) {
    return localeDetection;
  }
  const { localeDetectionByEntry, ...globalConfig } = config;
  return { ...globalConfig, ...localeDetectionByEntry?.[entryName] };
}

export function getBackendOptions(
  entryName: string,
  backend: BaseBackendOptions,
): BaseBackendOptions {
  const config: BackendOptions = backend;
  if (!('backendOptionsByEntry' in config)) {
    return backend;
  }
  const { backendOptionsByEntry, ...globalConfig } = config;
  return { ...globalConfig, ...backendOptionsByEntry?.[entryName] };
}
