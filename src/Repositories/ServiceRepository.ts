import Database from '../Services/firebase/Database'
import { ServiceInterface } from '../Interfaces/ServiceInterface'
import { DataSnapshot } from 'firebase-admin/lib/database'

// Design D6 ("After booking the agent cannot book") / D10 (assistant flow,
// task 8.2's optional notes share the same bound): notes are segments of
// `services/<id>/comment` joined with " | ". Both bounds are checked against
// the candidate joined string, so whichever is hit first stops further growth.
const MAX_SERVICE_NOTES = 3
// Exported for PinTextNote (design D3, task 10.1): the pin-time comment the
// backend keeps before the agent runs shares this same bound and separator,
// so there is one source of truth for both.
export const MAX_SERVICE_COMMENT_LENGTH = 240
export const NOTE_SEPARATOR = ' | '

class ServiceRepository {
  public async findServiceById(serviceId: string): Promise<ServiceInterface> {
    return new Promise((resolve, reject) => {
      Database.dbServices()
        .child(serviceId)
        .orderByKey()
        .once(
          'value',
          (snapshot) => {
            if (snapshot.exists()) resolve(<ServiceInterface>snapshot.val())
            else reject(new Error('not exist'))
          },
          (e) => {
            reject(e)
          }
        )
    })
  }

  public async findServiceStatusById(serviceId: string): Promise<string> {
    return new Promise((resolve, reject) => {
      Database.dbServices()
        .child(serviceId)
        .child('status')
        .once(
          'value',
          (snapshot) => {
            if (snapshot.exists()) resolve(<string>snapshot.val())
            else reject(new Error('not exist'))
          },
          (e) => {
            reject(e)
          }
        )
    })
  }

  public async updateStatus(serviceId: string, status: string): Promise<void> {
    await Database.dbServices().child(serviceId).update({ status: status })
  }

  public async create(service: ServiceInterface): Promise<ServiceInterface> {
    const res = Database.dbServices().push()
    service.id = res.key
    // 'bot' literal used instead of Service.ORIGIN_BOT to avoid a circular import (Service.ts imports ServiceRepository)
    service.origin = service.origin ?? 'bot'
    await res.set(service)
    return service
  }

  public onServiceChanged(onChanged: (data: DataSnapshot) => void): () => void {
    const query = Database.dbServices().orderByChild('created_at').limitToLast(100)
    query.on('child_changed', onChanged)
    return () => query.off('child_changed', onChanged)
  }

  // Design D9 / task 7.2's resolveActiveService: used only when no in-memory
  // session exists for the chat (e.g. an operator-created service, or a
  // restarted process). RTDB has no composite index for client_id +
  // wp_client_id, so each status is read by the indexed `status` field and
  // filtered in memory, pending before in_progress, most recent first.
  public async findActiveServiceId(clientId: string, wpClientId: string): Promise<string | null> {
    for (const status of ['pending', 'in_progress']) {
      const serviceId = await this.findMostRecentServiceIdByStatus(status, clientId, wpClientId)
      if (serviceId) return serviceId
    }
    return null
  }

  // design D6/D10, task 5.5 (reused by task 8.2's assistant-flow notes): appends
  // `note` to the service's comment, joined with " | ", inside an RTDB
  // transaction on `services/<id>/comment` so two concurrent appends (an agent
  // note and an assistant-flow note landing in the same instant) cannot clobber
  // each other. Existing notes are the current value split on the same
  // separator — this also counts an initial booking comment (a single,
  // unseparated string) as the first note. Once the bound would be exceeded —
  // three notes, or 240 characters in the joined result — the transaction's
  // update function returns `undefined`, which aborts it with no write
  // (firebase-admin semantics, same pattern as DriverRepository.removeIfStale):
  // the comment does not grow further and the limit can be reached from either
  // side (note count or total length) without extra bookkeeping. Returns
  // whether the note was actually appended, so callers can tell a note from one
  // that was silently dropped at the limit (e.g. AgentExecutor only reports
  // `add_service_note` as executed when this is true).
  public async appendComment(serviceId: string, note: string): Promise<boolean> {
    const result = await Database.dbServices()
      .child(serviceId)
      .child('comment')
      .transaction((current: string | null) => {
        const existingNotes = current ? current.split(NOTE_SEPARATOR) : []
        if (existingNotes.length >= MAX_SERVICE_NOTES) return undefined

        const candidate = [...existingNotes, note].join(NOTE_SEPARATOR)
        if (candidate.length > MAX_SERVICE_COMMENT_LENGTH) return undefined

        return candidate
      })

    return result.committed
  }

  // Fix F4: a turn in flight when the service already reached a terminal status
  // (terminated, or already canceled) must not overwrite it with `canceled`. Same
  // RTDB transaction pattern as appendComment / DriverRepository.removeIfStale: the
  // update function reads the live `status` value and aborts with no write (returns
  // `undefined`) unless it is still `pending` or `in_progress`, so the write and the
  // guard are atomic — no read-then-write race window. `result.committed` tells the
  // caller whether the cancellation actually happened.
  public async cancelIfActive(serviceId: string): Promise<boolean> {
    const result = await Database.dbServices()
      .child(serviceId)
      .child('status')
      .transaction((current: string | null) => {
        if (current !== 'pending' && current !== 'in_progress') return undefined
        return 'canceled'
      })

    return result.committed
  }

  // Fix (validator finding L1): an INSIST tap queued against a session whose bound
  // `service_id` is stale (the service already reached a terminal status — canceled,
  // terminated — while the turn was in flight) must not bump that service's
  // `created_at` or make `insistService` send `INSISTING` for it. Same conditional-
  // transaction shape as `cancelIfActive`: the update function reads the live service
  // node and aborts with no write (returns `undefined`) unless `status` is still
  // `pending`, so the status check and the `created_at` write are atomic — no
  // read-then-write race window. The whole node round-trips through the transaction
  // (not just `created_at`) because the guard needs to read a sibling field.
  public async requeueIfPending(serviceId: string, createdAt: number): Promise<boolean> {
    const result = await Database.dbServices()
      .child(serviceId)
      .transaction((current: ServiceInterface | null) => {
        if (!current || current.status !== 'pending') return undefined
        return { ...current, created_at: createdAt }
      })

    return result.committed
  }

  private async findMostRecentServiceIdByStatus(
    status: string,
    clientId: string,
    wpClientId: string
  ): Promise<string | null> {
    return new Promise((resolve, reject) => {
      Database.dbServices()
        .orderByChild('status')
        .equalTo(status)
        .once(
          'value',
          (snapshot) => {
            const matches: ServiceInterface[] = []
            snapshot.forEach((child) => {
              const service = <ServiceInterface>child.val()
              if (service.client_id === clientId && service.wp_client_id === wpClientId) {
                matches.push(service)
              }
              return false
            })
            const best = matches.sort((a, b) => b.created_at - a.created_at)[0]
            resolve(best?.id ?? null)
          },
          (e) => {
            reject(e)
          }
        )
    })
  }
}

export default new ServiceRepository()
