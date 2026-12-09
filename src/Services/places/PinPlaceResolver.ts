import Container from '../../Container/Container'
import config from '../../../config'
import MessageHelper from '../../Helpers/MessageHelper'
import { PlaceInterface } from '../../Interfaces/PlaceInterface'
import { WpLocation } from '../../Types/WpLocation'
import { PlaceMatcherCatalogEntry } from './PlaceMatcher'

const EARTH_RADIUS_METERS = 6371000
const METERS_PER_ROUNDING_STEP = 50
const METERS_PER_KILOMETER = 1000

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180
}

/** Great-circle distance between two lat/lng pairs, in meters. */
function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = toRadians(lat2 - lat1)
  const dLng = toRadians(lng2 - lng1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(Math.min(1, a)))
}

/**
 * Collapses stray/repeated whitespace and trims the ends, without touching
 * case or accents (this is a display helper, not the matcher's `normalize`).
 * 147+ catalog names are stored with stray spaces (design D5).
 */
function cleanDisplayName(name: string): string {
  return name.replace(/\s+/g, ' ').trim()
}

/**
 * "<N> metros" under 1 km, "<N>,<N> km" from 1 km on, decimal comma. The
 * distance is rounded to the nearest 50 m first and the km form is derived
 * from that same rounded value, so 1,240 m (rounded to 1,250 m) reads as
 * "1,2 km", not "1,3 km".
 */
function formatDistance(meters: number): string {
  const rounded = Math.round(meters / METERS_PER_ROUNDING_STEP) * METERS_PER_ROUNDING_STEP
  if (rounded < METERS_PER_KILOMETER) return `${rounded} metros`

  const tenthsOfKm = Math.floor(rounded / (METERS_PER_KILOMETER / 10))
  const wholeKm = Math.floor(tenthsOfKm / 10)
  const decimalKm = tenthsOfKm % 10
  return `${wholeKm},${decimalKm} km`
}

interface NearestPlace {
  entry: PlaceMatcherCatalogEntry
  distanceMeters: number
}

function findNearest(
  catalog: PlaceMatcherCatalogEntry[],
  lat: number,
  lng: number
): NearestPlace | null {
  let nearest: NearestPlace | null = null

  for (const entry of catalog) {
    if (typeof entry.lat !== 'number' || typeof entry.lng !== 'number') continue

    const distanceMeters = haversineMeters(lat, lng, entry.lat, entry.lng)
    if (!nearest || distanceMeters < nearest.distanceMeters) {
      nearest = { entry, distanceMeters }
    }
  }

  return nearest
}

/**
 * Resolves a GPS pin into a bookable place (design D3, spec
 * `chatbot-place-resolution` "Pin naming from the nearest catalog place").
 * Used by both the agent turn (pin-only `BOOKING`, task 5.3) and the
 * `assistant` flow (task 8.1); keeps the pin's exact coordinates and names
 * it from its own name, the nearest catalog place, or a generic fallback.
 *
 * The nearest place is found with haversine over the cached catalog
 * (`PlaceSearchRepository.getCatalog`, task 2.3) — no database query here,
 * no PostGIS.
 */
export default class PinPlaceResolver {
  static async resolve(pin: WpLocation, cityId: string): Promise<PlaceInterface> {
    const place = (name: string): PlaceInterface => ({
      id: '',
      name,
      lat: pin.lat,
      lng: pin.lng,
      location: null,
      cityId,
    })

    const ownName = pin.name && pin.name !== MessageHelper.LOCATION_NO_NAME ? pin.name : null
    if (ownName) return place(cleanDisplayName(ownName))

    const catalog = await Container.getPlaceSearchRepository().getCatalog(cityId)
    const nearest = findNearest(catalog, pin.lat, pin.lng)
    if (!nearest) return place('Ubicación compartida')

    const nearestName = cleanDisplayName(nearest.entry.name)

    if (nearest.distanceMeters <= config.PIN_NEAR_METERS) {
      return place(`Cerca de ${nearestName}`)
    }
    if (nearest.distanceMeters <= config.PIN_FAR_METERS) {
      return place(`${nearestName} (a ${formatDistance(nearest.distanceMeters)})`)
    }
    return place('Ubicación compartida')
  }
}
