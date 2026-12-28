'use client';

import * as React from 'react';

export class ClassA extends React.Component {
  /** @override */
  render() {
    return React.createElement('div');
  }
}

export function ComponentA() {
  return React.createElement(`div`);
}

export const MemoizedComponentA = React.memo(ComponentA);

export const ComponentB = function () {
  return React.createElement(`div`);
};

export const foo = 1;

export { ClientComponentWithServerAction as ComponentC } from './client-component-with-server-action.jsx';

const bar = 2;

const ComponentF = () => React.createElement(`div`);

export { bar, ComponentE, ComponentF, D as ComponentD };

function D() {
  return React.createElement(`div`);
}

function ComponentE() {
  return React.createElement(`div`);
}

export default function () {
  return null;
}
