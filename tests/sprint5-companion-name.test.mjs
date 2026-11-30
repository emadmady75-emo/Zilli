import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as preferences from '../src/lib/preferences.ts';
import { translations } from '../src/lib/i18n/translations.ts';

const source = readFileSync(new URL('../src/components/companion-fields.tsx', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } });
const require = createRequire(import.meta.url);
function fields(language, props) {
  const exports = {};
  runInNewContext(outputText, { exports, require: name => ({
    '@/lib/preferences': preferences, './companion-stage': { auraStyle: () => ({}), AvatarArt: () => null },
    './language-provider': { useLanguage: () => ({ copy: translations[language], language }) },
  })[name] ?? require(name) });
  return exports.CompanionFields(props).props.children[1];
}

const value = { nickname: 'QA', userGender: 'male', name: 'Adam', gender: 'male', avatar: 'mared_classic', aura: '#6366F1' };
test('a first native input event claims the name even when the edited value matches the suggestion', () => {
  let edits = 0, updated;
  const label = fields('en', { value, update: next => { updated = next; }, onNameEdit: () => { edits++; } });
  const input = label.props.children[1];
  assert.equal(typeof input.props.onInput, 'function', 'equal-value edits still dispatch input, not a React change');
  input.props.onInput({ currentTarget: { value: 'Adam' } });
  assert.equal(edits, 1);
  assert.equal(updated.name, 'Adam');
});

test('both locales give the companion name its dedicated label', () => {
  for (const [language, expected] of [['en', 'Name your companion'], ['ar', 'سمّي ظلّك']]) {
    const label = fields(language, { value, update: () => {} });
    assert.equal(label.props.children[0], expected);
    assert.equal(label.props.children[1].props.dir, 'auto');
  }
});
