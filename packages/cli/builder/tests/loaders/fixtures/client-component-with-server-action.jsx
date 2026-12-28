'use client';

import * as React from 'react';
import { foo } from './server-actions';

export function ClientComponentWithServerAction() {
  const [result, setResult] = React.useState('Run action');
  return React.createElement(
    'button',
    {
      type: 'button',
      onClick: () => foo().then(setResult),
    },
    result,
  );
}
