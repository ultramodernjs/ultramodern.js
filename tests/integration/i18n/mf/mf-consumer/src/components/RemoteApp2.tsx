import {
  createRemoteAppComponent,
  type RemoteModule,
} from '@module-federation/modern-js-v3/react';
import { loadRemote } from '@module-federation/modern-js-v3/runtime';
import {
  createRemoteAppErrorFallback,
  createRemoteAppLoadingFallback,
} from './remoteAppFallback';

const RemoteApp = createRemoteAppComponent({
  loader: () =>
    loadRemote<RemoteModule>('AppRemote/export-app-custom').then(remote => {
      if (remote === null) {
        throw new Error('Failed to load AppRemote/export-app-custom');
      }
      return remote;
    }),
  export: 'provider',
  fallback: createRemoteAppErrorFallback('app-remote-custom'),
  loading: createRemoteAppLoadingFallback('app-remote-custom'),
});

export default RemoteApp;
