import {
  createRemoteAppComponent,
  type RemoteModule,
} from '@module-federation/modern-js-v3/react';
import { loadRemote } from '@module-federation/modern-js-v3/runtime';
import {
  createRemoteAppErrorFallback,
  createRemoteAppLoadingFallback,
} from './remoteAppFallback';

const RemoteAppUnavailable = createRemoteAppComponent({
  loader: () =>
    loadRemote<RemoteModule>('AppRemote/export-app-unavailable').then(
      remote => {
        if (remote === null) {
          throw new Error('Failed to load AppRemote/export-app-unavailable');
        }
        return remote;
      },
    ),
  export: 'provider',
  fallback: createRemoteAppErrorFallback('app-remote-unavailable'),
  loading: createRemoteAppLoadingFallback('app-remote-unavailable'),
});

export default RemoteAppUnavailable;
