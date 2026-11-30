import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { App } from '../src/app';

it('renders the Congelator heading', () => {
  expect(renderToStaticMarkup(<App />)).toContain('<h1>Congelator</h1>');
});
