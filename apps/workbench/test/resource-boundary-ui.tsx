import { createRoot } from 'react-dom/client';
import '../src/styles/app.css';
import { useState } from 'react';
import { NativeResourceBoundary } from '../src/components/NativeResourceBoundary';
import '../src/styles/developer-workbench.css';
let broken = false;
function IndependentResource() {
  if (broken) throw Error('controlled resource render failure');
  return (
    <input
      data-check-scaffold
      aria-label="terminal search"
      defaultValue="retained query"
    />
  );
}
function Fixture() {
  const [revision, setRevision] = useState(0);
  const [resource, setResource] = useState('first');
  return (
    <main data-revision={revision}>
      <label data-check-scaffold>
        conversation draft
        <textarea
          aria-label="conversation draft"
          defaultValue="working draft"
        />
      </label>
      <label data-check-scaffold>
        editor buffer
        <textarea aria-label="editor buffer" defaultValue="unsaved source" />
      </label>
      <button
        data-check-scaffold
        onClick={() => {
          broken = true;
          setRevision((value) => value + 1);
        }}
      >
        fail resource
      </button>
      <button
        data-check-scaffold
        onClick={() => {
          broken = false;
        }}
      >
        repair source
      </button>
      <button
        data-check-scaffold
        onClick={() => {
          broken = false;
          setResource('second');
        }}
      >
        choose healthy resource
      </button>
      <NativeResourceBoundary name="terminal" resetKey={resource}>
        <IndependentResource />
      </NativeResourceBoundary>
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<Fixture />);
