import * as fs from 'fs'
import * as path from 'path'
import { buildIndex, match, PlaceMatcherCatalogEntry } from '../PlaceMatcher'

// Small in-test catalog (design D5 / chatbot-place-resolution spec). Only
// `id` and `name` are set on purpose: the benchmark fixture (task 2.2) only
// carries those two fields, so the matcher must work with just them.
const CATALOG: PlaceMatcherCatalogEntry[] = [
  { id: 'p-catay', name: 'Catay' },
  { id: 'p-valencia', name: 'El Valencia' },
  { id: 'p-esmeralda', name: 'La Esmeralda' },
  { id: 'p-lapaz', name: 'La Paz' },
  { id: 'p-mirador', name: 'Mirador De La Paz' },
  { id: 'p-unicentro', name: 'Centro Comercial Unicentro' },
  { id: 'p-piopio', name: 'Pío Pío Santa Elena' },
  { id: 'p-piedrasur', name: 'Piedra Sur' },
  { id: 'p-piedraazul', name: 'Piedra Azul' },
  { id: 'p-yambitara', name: 'Yambitara' },
  { id: 'p-centro', name: 'Centro' },
  { id: 'p-tizon', name: 'El Tizón Rojo' },
  { id: 'p-pandiguando', name: 'Pandiguando' },
  { id: 'p-vereda', name: 'Vereda De Torres ' },
  { id: 'p-edificio-girasoles', name: 'Edificio Girasoles' },
  { id: 'p-terminal-transportes', name: 'Terminal De Transportes' },
  { id: 'p-terminal-intermunicipal', name: 'Terminal Intermunicipal' },
  { id: 'p-terminal-satelite', name: 'Terminal Satélite' },
]

const INDEX = buildIndex(CATALOG)

function idsOf(result: { candidates: PlaceMatcherCatalogEntry[] }): string[] {
  return result.candidates.map((c) => c.id)
}

describe('PlaceMatcher', () => {
  describe('Strong candidate from phrase and unique matches', () => {
    it('is strong when the text equals an existing place name ignoring case', () => {
      const result = match(INDEX, 'catay')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-catay'])
    })

    it('resolves a name inside a longer text', () => {
      const result = match(INDEX, 'Yambitara 2 etapa casa 169')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-yambitara'])
    })

    it('prefers the longer name over the name it contains', () => {
      const result = match(INDEX, 'mirador de la paz')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-mirador'])
    })

    it('is not strong when two unrelated places are both named in the text', () => {
      const result = match(INDEX, 'catay valencia')

      expect(result.hasStrongCandidate).toBe(false)
      expect(idsOf(result).sort()).toEqual(['p-catay', 'p-valencia'])
    })

    it('resolves the only place containing a unique distinctive word', () => {
      const result = match(INDEX, 'unicentro')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-unicentro'])
    })

    it('is not strong for a business that only shares a neighborhood name', () => {
      const result = match(INDEX, 'santa elena')

      expect(result.hasStrongCandidate).toBe(false)
      expect(idsOf(result)).toContain('p-piopio')
    })

    it('does not form a name from words that are not consecutive', () => {
      const result = match(INDEX, 'piedra sur casa azul')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-piedrasur'])
    })

    it('resolves a near spelling to the only place that is close to it', () => {
      const result = match(INDEX, 'yanbitara')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-yambitara'])
    })

    it('is not strong when no place matches the text', () => {
      const result = match(INDEX, 'la sabrosura')

      expect(result.hasStrongCandidate).toBe(false)
      expect(result.candidates).toEqual([])
    })
  })

  describe('Place-type words do not identify a place', () => {
    it('resolves the name when a type word precedes it', () => {
      const result = match(INDEX, 'barrio la esmeralda')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-esmeralda'])
    })

    it('returns no candidates when only a type word is in common', () => {
      const result = match(INDEX, 'edificio natura')

      expect(result.hasStrongCandidate).toBe(false)
      expect(result.candidates).toEqual([])
    })

    it('matches a place whose whole name is a type word against the same text', () => {
      const result = match(INDEX, 'centro')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-centro'])
    })
  })

  describe('Pickup text is split into place and reference', () => {
    it('carries the neighborhood-plus-building remainder as the reference', () => {
      const result = match(INDEX, 'Catay edificio natura')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-catay'])
      expect(result.reference).toBe('edificio natura')
    })

    it('leaves the reference empty when only a type word remains', () => {
      const result = match(INDEX, 'barrio valencia')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-valencia'])
      expect(result.reference).toBe('')
    })

    it('carries the reference that comes after the name', () => {
      const result = match(INDEX, 'barrio la esmeralda casa verde')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-esmeralda'])
      expect(result.reference).toBe('casa verde')
    })
  })

  describe('Candidates are the best-ranked matches', () => {
    it('returns every place that contains a shared word', () => {
      const result = match(INDEX, 'terminal')

      expect(result.hasStrongCandidate).toBe(false)
      expect(idsOf(result).sort()).toEqual(
        ['p-terminal-transportes', 'p-terminal-intermunicipal', 'p-terminal-satelite'].sort()
      )
    })

    it('is empty when nothing qualifies', () => {
      const result = match(INDEX, 'la sabrosura')

      expect(result.candidates).toEqual([])
    })

    it('ranks places named in the text ahead of single-word matches', () => {
      const result = match(INDEX, 'catay valencia terminal')

      expect(result.hasStrongCandidate).toBe(false)
      const ids = idsOf(result)
      expect(ids.slice(0, 2).sort()).toEqual(['p-catay', 'p-valencia'])
    })
  })

  describe('Non-place text is not searched', () => {
    it('reports a service word as not a place', () => {
      const result = match(INDEX, 'servicio')

      expect(result.notAPlace).toBe(true)
      expect(result.hasStrongCandidate).toBe(false)
      expect(result.candidates).toEqual([])
    })

    it('reports placeholder text as not a place', () => {
      const result = match(INDEX, 'lugar de recogida no especificado')

      expect(result.notAPlace).toBe(true)
      expect(result.hasStrongCandidate).toBe(false)
      expect(result.candidates).toEqual([])
    })

    it('reports a ride-request phrase as not a place', () => {
      const result = match(INDEX, 'un móvil')

      expect(result.notAPlace).toBe(true)
    })

    it('reports a greeting as not a place', () => {
      const result = match(INDEX, 'hola')

      expect(result.notAPlace).toBe(true)
    })
  })

  describe('Accent-insensitive matching across strategies', () => {
    it('matches a catalog name with accents against a query without them', () => {
      const result = match(INDEX, 'tizon rojo')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-tizon'])
    })

    it('matches identically when the query carries the accents instead', () => {
      const result = match(INDEX, 'Tizón Rojo')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-tizon'])
    })

    it('matches literally once accents are folded on both sides', () => {
      const result = match(INDEX, 'pandiguándo')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-pandiguando'])
    })

    it('matches a catalog name stored with stray spaces', () => {
      const result = match(INDEX, 'vereda de torres')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-vereda'])
    })
  })

  // Amendments after the 2026-12-09 QA run (task 10.2, design D5): "edificio
  // natura" used to list "Edifico Dpietro" (a catalog typo of the type word
  // "edificio") and "Museo De Historia Natural" (a near spelling of one word
  // among three distinctive ones). Each scenario below uses its own small
  // catalog, scoped to what the spec scenario needs.
  describe('A type word in the text gives no distinctive evidence', () => {
    it('does not return a catalog name that only misspells a type word', () => {
      const catalog: PlaceMatcherCatalogEntry[] = [
        { id: 'p-edifico', name: 'Edifico Dpietro' },
        { id: 'p-catay', name: 'Catay' },
      ]
      const index = buildIndex(catalog)

      const result = match(index, 'edificio natura')

      expect(result.hasStrongCandidate).toBe(false)
      expect(result.candidates).toEqual([])
    })

    it('still finds the misspelled catalog name by its own name', () => {
      const catalog: PlaceMatcherCatalogEntry[] = [{ id: 'p-edifico', name: 'Edifico Dpietro' }]
      const index = buildIndex(catalog)

      const result = match(index, 'edificio dpietro')

      expect(result.hasStrongCandidate).toBe(true)
      expect(idsOf(result)).toEqual(['p-edifico'])
    })
  })

  describe('A near spelling alone lists a place only when it covers the whole name', () => {
    it('does not list a place whose only match is a near spelling of one word among several', () => {
      const catalog: PlaceMatcherCatalogEntry[] = [
        { id: 'p-museo', name: 'Museo De Historia Natural' },
      ]
      const index = buildIndex(catalog)

      expect(match(index, 'edificio natura').candidates).toEqual([])
      expect(match(index, 'natura').candidates).toEqual([])
    })

    it('still lists both places sharing a misspelled word', () => {
      const catalog: PlaceMatcherCatalogEntry[] = [
        { id: 'p-campanario-cc', name: 'Campanario Centro Comercial' },
        { id: 'p-torres-campanario', name: 'Torres De Campanario' },
      ]
      const index = buildIndex(catalog)

      const result = match(index, 'campanaro')

      expect(result.hasStrongCandidate).toBe(false)
      expect(idsOf(result).sort()).toEqual(['p-campanario-cc', 'p-torres-campanario'])
    })

    it('still lists a longer name sharing the exact word', () => {
      const catalog: PlaceMatcherCatalogEntry[] = [
        { id: 'p-terminal-transportes', name: 'Terminal De Transportes' },
        { id: 'p-parqueadero-terminal', name: 'Parqueadero Terminal' },
      ]
      const index = buildIndex(catalog)

      const result = match(index, 'terminal')

      expect(result.hasStrongCandidate).toBe(false)
      expect(idsOf(result).sort()).toEqual(['p-parqueadero-terminal', 'p-terminal-transportes'])
    })
  })

  describe('Against the real catalog fixture', () => {
    interface CatalogFixtureEntry {
      id: string
      name: string
    }

    function loadRealCatalog(): PlaceMatcherCatalogEntry[] {
      const filePath = path.join(__dirname, 'fixtures', 'places-catalog.json')
      const entries: CatalogFixtureEntry[] = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      return entries
    }

    const REAL_INDEX = buildIndex(loadRealCatalog())

    it('returns zero candidates and no strong candidate for "edificio natura"', () => {
      const result = match(REAL_INDEX, 'edificio natura')

      expect(result.hasStrongCandidate).toBe(false)
      expect(result.candidates).toEqual([])
    })

    it('still resolves "Catay edificio natura" to the strong candidate Catay', () => {
      const result = match(REAL_INDEX, 'Catay edificio natura')

      expect(result.hasStrongCandidate).toBe(true)
      expect(result.candidates[0].name).toBe('Catay')
      expect(result.reference).toBe('edificio natura')
    })

    it('still lists every place containing "terminal" for a bare "terminal" query', () => {
      const result = match(REAL_INDEX, 'terminal')

      expect(result.candidates.length).toBeGreaterThan(0)
      for (const candidate of result.candidates) {
        expect(candidate.name.toLowerCase()).toContain('terminal')
      }
    })
  })
})
