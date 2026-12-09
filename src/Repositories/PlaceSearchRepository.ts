import { Sequelize, QueryTypes } from 'sequelize'
import {
  PlaceMatcherCandidate,
  PlaceMatcherCatalogEntry,
  PlaceMatcherIndex,
  buildIndex,
  cleanDisplayName,
  match,
} from '../Services/places/PlaceMatcher'

// Design D5 (`natural-chatbot-flow`): the catalog is small enough (1,640+
// rows) to load whole and keep in memory; refreshing every 5 minutes keeps
// newly stored/deleted places visible without hitting the database on every
// search_place call. PlaceController invalidates this early on a write.
const CATALOG_TTL_MS = 5 * 60 * 1000

interface CatalogRow {
  id: string
  name: string
  lat: number
  lng: number
  cityId: string
}

interface SearchOptions {
  cityId?: string
}

export interface PlaceSearchResult {
  candidates: PlaceMatcherCandidate[]
  hasStrongCandidate: boolean
  reference: string
  notAPlace: boolean
}

/**
 * Data access for place matching (design D5). The only query this class
 * still issues loads the whole catalog (`id, name, lat, lng, city_id`);
 * every ranking decision now lives in the pure `PlaceMatcher` module. The
 * catalog and the index built from it are cached together, refreshed every
 * 5 minutes and invalidated early by `PlaceController` on store/delete.
 *
 * `getCatalog()` exposes the same cached rows (filterable by city) for
 * `PinPlaceResolver` (task 3.2), which needs lat/lng/cityId for its
 * haversine nearest-place search, not text matching.
 */
class PlaceSearchRepository {
  private sequelize: Sequelize
  private catalog: PlaceMatcherCatalogEntry[] = []
  private indexesByCity: Map<string, PlaceMatcherIndex> = new Map()
  private loadedAt: number | null = null
  private loadingPromise: Promise<void> | null = null

  constructor(sequelizeInstance: Sequelize) {
    this.sequelize = sequelizeInstance
  }

  /**
   * Forces the next catalog access to reload from the database, bypassing
   * the 5-minute TTL. Called by `PlaceController` right after a place is
   * stored or deleted.
   */
  invalidate(): void {
    this.loadedAt = null
    this.indexesByCity.clear()
  }

  /**
   * The cached catalog, refreshed if stale. Filtered by `cityId` when given
   * (task 3.2's `PinPlaceResolver` searches within one city).
   */
  async getCatalog(cityId?: string): Promise<PlaceMatcherCatalogEntry[]> {
    await this.ensureFresh()
    return cityId ? this.catalog.filter((entry) => entry.cityId === cityId) : this.catalog
  }

  /**
   * Matches `query` against the cached catalog (optionally scoped to a
   * city, mirroring the old per-strategy `WHERE city_id = :cityId` clause)
   * and logs the verdict. Single consumer: `Store.findPlacesWithSuggestions`.
   */
  async searchWithSuggestions(
    query: string,
    options: SearchOptions = {}
  ): Promise<PlaceSearchResult> {
    await this.ensureFresh()
    const index = this.getIndex(options.cityId)
    const result = match(index, query)

    console.log(
      JSON.stringify({
        event: 'place_search_verdict',
        query: query.slice(0, 60),
        hasStrongCandidate: result.hasStrongCandidate,
        rule: result.rule,
        candidateCount: result.candidates.length,
        notAPlace: result.notAPlace,
      })
    )

    return {
      candidates: result.candidates,
      hasStrongCandidate: result.hasStrongCandidate,
      reference: result.reference,
      notAPlace: result.notAPlace,
    }
  }

  private async ensureFresh(): Promise<void> {
    const stale = this.loadedAt === null || Date.now() - this.loadedAt >= CATALOG_TTL_MS
    if (!stale) return

    if (!this.loadingPromise) {
      this.loadingPromise = this.loadCatalog().finally(() => {
        this.loadingPromise = null
      })
    }
    await this.loadingPromise
  }

  private async loadCatalog(): Promise<void> {
    const rows = await this.sequelize.query<CatalogRow>(
      `SELECT id, name, lat, lng, city_id AS "cityId" FROM "places"`,
      { type: QueryTypes.SELECT }
    )

    // Task 10.3: 147+ catalog rows are stored with stray spaces; names are
    // cleaned here (not rewritten in the database) so every candidate and
    // pin name built from this cached catalog is already clean.
    this.catalog = rows.map((row) => ({ ...row, name: cleanDisplayName(row.name) }))
    this.indexesByCity.clear()
    this.loadedAt = Date.now()
  }

  /** Lazily built, cached alongside the catalog; cleared on every reload. */
  private getIndex(cityId?: string): PlaceMatcherIndex {
    const key = cityId ?? ''
    let index = this.indexesByCity.get(key)
    if (!index) {
      const entries = cityId
        ? this.catalog.filter((entry) => entry.cityId === cityId)
        : this.catalog
      index = buildIndex(entries)
      this.indexesByCity.set(key, index)
    }
    return index
  }
}

export default PlaceSearchRepository
