import { I18n } from 'i18n'
import path from 'path'

export class Locale {
  static instance: Locale
  public i18n: I18n

  private constructor() {
    this.i18n = new I18n()
    this.i18n.configure({
      locales: ['en', 'es'],
      directory: path.join(__dirname, '../locales'),
      defaultLocale: 'es',
      objectNotation: true,
      register: global,
      updateFiles: false,
      syncFiles: false,
    })
  }

  public static getInstance(): Locale {
    if (!Locale.instance) {
      Locale.instance = new Locale()
    }
    return Locale.instance
  }

  public __(key: string): string {
    return this.i18n.__(key)
  }

  /**
   * A miss still caches the key in i18n's in-memory catalog (harmless —
   * `updateFiles: false` means nothing is ever written to disk), so this
   * falls back to the stored vehicle color name instead of surfacing the
   * raw `colors.<name>` lookup key to the customer.
   */
  public translateColor(name: string | null | undefined): string {
    const trimmed = (name ?? '').trim()
    if (!trimmed) return ''

    const key = 'colors.' + trimmed.toLowerCase()
    const translated = this.i18n.__(key)
    if (translated !== key) return translated

    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase()
  }
}
