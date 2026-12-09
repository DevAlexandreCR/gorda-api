import fs from 'fs'
import path from 'path'
import { Locale } from '../Locale'

const ES_LOCALE_PATH = path.join(__dirname, '../../locales/es.json')

describe('Locale.translateColor', () => {
  it('translates a known English color key to Spanish', () => {
    expect(Locale.getInstance().translateColor('black')).toBe('Negro')
  })

  it('is case-insensitive and trims whitespace on a known key', () => {
    expect(Locale.getInstance().translateColor('BLACK')).toBe('Negro')
    expect(Locale.getInstance().translateColor(' black ')).toBe('Negro')
  })

  it('falls back to the capitalized stored name on an unknown Spanish name', () => {
    expect(Locale.getInstance().translateColor('negro')).toBe('Negro')
  })

  it('falls back to the trimmed, capitalized stored name when it carries trailing whitespace', () => {
    expect(Locale.getInstance().translateColor('gris ')).toBe('Gris')
  })

  it('leaves an already-capitalized unknown name unchanged', () => {
    expect(Locale.getInstance().translateColor('Negro')).toBe('Negro')
  })

  it('returns an empty string for empty, null or undefined input', () => {
    expect(Locale.getInstance().translateColor('')).toBe('')
    expect(Locale.getInstance().translateColor(null)).toBe('')
    expect(Locale.getInstance().translateColor(undefined)).toBe('')
  })

  it('never writes to src/locales/es.json on a missing-key lookup', () => {
    const before = fs.readFileSync(ES_LOCALE_PATH, 'utf8')

    Locale.getInstance().translateColor('qa-missing-color')
    Locale.getInstance().__('colors.qa-missing-color')

    const after = fs.readFileSync(ES_LOCALE_PATH, 'utf8')
    expect(after).toBe(before)
  })
})
