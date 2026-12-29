import get, { exception } from '@api/lambda/error/index';
import getManaged, { exceptionManaged } from '@api/lambda/error/managed';

import { useEffect, useState } from 'react';

const serializeError = (error: unknown): string => {
  if (!Boolean(error)) return 'null';

  try {
    const errorInfo: Record<string, unknown> = {};
    if (
      ((typeof error === 'object' && error !== null) ||
        typeof error === 'function') &&
      'status' in error &&
      Boolean(error.status)
    ) {
      errorInfo['status'] = error.status;
    }
    if (typeof error === 'object' && error !== null) {
      for (const [key, value] of Object.entries(error)) {
        errorInfo[key] = value;
      }
    }

    return JSON.stringify(errorInfo, null, 2);
  } catch {
    return `Error serialization failed: ${String(error)}`;
  }
};

const ErrorDisplay = ({ title, error }: { title: string; error: unknown }) => (
  <div className={title}>
    {title}: <pre>{serializeError(error)}</pre>
  </div>
);

const Page = () => {
  const apiCalls = [
    { name: 'get', api: get },
    { name: 'exception', api: exception },
    { name: 'getManaged', api: getManaged },
    {
      name: 'exceptionManaged',
      api: exceptionManaged,
    },
  ];

  const [errorStates, setErrorStates] = useState<Record<string, unknown>>({});

  useEffect(() => {
    apiCalls.forEach(call => {
      call
        .api()
        .then((result: unknown) => {
          setErrorStates(prev => ({
            ...prev,
            [call.name]: result,
          }));
        })
        .catch((error: unknown) => {
          setErrorStates(prev => ({
            ...prev,
            [call.name]: error,
          }));
        });
    });
  }, []);

  return (
    <div>
      {apiCalls.map(call => (
        <ErrorDisplay
          key={call.name}
          title={call.name}
          error={errorStates[call.name]}
        />
      ))}
    </div>
  );
};

export default Page;
