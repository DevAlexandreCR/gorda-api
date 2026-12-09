import Database from '../Services/firebase/Database'
import { ServiceInterface } from '../Interfaces/ServiceInterface'
import { DataSnapshot } from 'firebase-admin/lib/database'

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
