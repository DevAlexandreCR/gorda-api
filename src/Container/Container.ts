import sequelize from '../Database/sequelize'
import PlaceRepository from '../Repositories/PlaceRepository'
import PlaceSearchRepository from '../Repositories/PlaceSearchRepository'
import ClientRepository from '../Repositories/ClientRepository'
import MasterDataRepository from '../Repositories/MasterDataRepository'
import UserRecordRepository from '../Repositories/UserRecordRepository'
import DriverRecordRepository from '../Repositories/DriverRecordRepository'
import DriverTokenRecordRepository from '../Repositories/DriverTokenRecordRepository'
import ServiceHistoryRepository from '../Repositories/ServiceHistoryRepository'
import ServiceMetricsDailyRepository from '../Repositories/ServiceMetricsDailyRepository'
import BillingRepository from '../Repositories/BillingRepository'
import RechargeRepository from '../Repositories/RechargeRepository'
import MonthlyPaymentRepository from '../Repositories/MonthlyPaymentRepository'
import MonthlyPaymentSettingsRepository from '../Repositories/MonthlyPaymentSettingsRepository'
import PaymentsAuditRepository from '../Repositories/PaymentsAuditRepository'
import OutboundDeliveryRepository from '../Repositories/OutboundDeliveryRepository'

class Container {
  private static sequelizeInstance: typeof sequelize
  private static placeRepository: PlaceRepository
  private static placeSearchRepository: PlaceSearchRepository
  private static clientRepository: ClientRepository
  private static masterDataRepository: MasterDataRepository
  private static userRecordRepository: UserRecordRepository
  private static driverRecordRepository: DriverRecordRepository
  private static driverTokenRecordRepository: DriverTokenRecordRepository
  private static serviceHistoryRepository: ServiceHistoryRepository
  private static serviceMetricsDailyRepository: ServiceMetricsDailyRepository
  private static billingRepository: BillingRepository
  private static rechargeRepository: RechargeRepository
  private static monthlyPaymentRepository: MonthlyPaymentRepository
  private static monthlyPaymentSettingsRepository: MonthlyPaymentSettingsRepository
  private static paymentsAuditRepository: PaymentsAuditRepository
  private static outboundDeliveryRepository: OutboundDeliveryRepository

  /**
   * Get or create Sequelize instance
   */
  static getSequelize(): typeof sequelize {
    if (!this.sequelizeInstance) {
      this.sequelizeInstance = sequelize
    }
    return this.sequelizeInstance
  }

  /**
   * Get or create PlaceRepository instance
   */
  static getPlaceRepository(): PlaceRepository {
    if (!this.placeRepository) {
      this.placeRepository = new PlaceRepository(this.getSequelize())
    }
    return this.placeRepository
  }

  /**
   * Get or create PlaceSearchRepository instance
   */
  static getPlaceSearchRepository(): PlaceSearchRepository {
    if (!this.placeSearchRepository) {
      this.placeSearchRepository = new PlaceSearchRepository(this.getSequelize())
    }
    return this.placeSearchRepository
  }

  /**
   * Get or create ClientRepository instance
   */
  static getClientRepository(): ClientRepository {
    if (!this.clientRepository) {
      this.clientRepository = new ClientRepository(this.getSequelize())
    }
    return this.clientRepository
  }

  static getMasterDataRepository(): MasterDataRepository {
    if (!this.masterDataRepository) {
      this.masterDataRepository = new MasterDataRepository(this.getSequelize())
    }
    return this.masterDataRepository
  }

  static getUserRecordRepository(): UserRecordRepository {
    if (!this.userRecordRepository) {
      this.userRecordRepository = new UserRecordRepository()
    }
    return this.userRecordRepository
  }

  static getDriverRecordRepository(): DriverRecordRepository {
    if (!this.driverRecordRepository) {
      this.driverRecordRepository = new DriverRecordRepository()
    }
    return this.driverRecordRepository
  }

  static getDriverTokenRecordRepository(): DriverTokenRecordRepository {
    if (!this.driverTokenRecordRepository) {
      this.driverTokenRecordRepository = new DriverTokenRecordRepository()
    }
    return this.driverTokenRecordRepository
  }

  static getServiceHistoryRepository(): ServiceHistoryRepository {
    if (!this.serviceHistoryRepository) {
      this.serviceHistoryRepository = new ServiceHistoryRepository()
    }
    return this.serviceHistoryRepository
  }

  static getServiceMetricsDailyRepository(): ServiceMetricsDailyRepository {
    if (!this.serviceMetricsDailyRepository) {
      this.serviceMetricsDailyRepository = new ServiceMetricsDailyRepository()
    }
    return this.serviceMetricsDailyRepository
  }

  static getBillingRepository(): BillingRepository {
    if (!this.billingRepository) {
      this.billingRepository = new BillingRepository()
    }
    return this.billingRepository
  }

  static getRechargeRepository(): RechargeRepository {
    if (!this.rechargeRepository) {
      this.rechargeRepository = new RechargeRepository()
    }
    return this.rechargeRepository
  }

  static getMonthlyPaymentRepository(): MonthlyPaymentRepository {
    if (!this.monthlyPaymentRepository) {
      this.monthlyPaymentRepository = new MonthlyPaymentRepository()
    }
    return this.monthlyPaymentRepository
  }

  static getMonthlyPaymentSettingsRepository(): MonthlyPaymentSettingsRepository {
    if (!this.monthlyPaymentSettingsRepository) {
      this.monthlyPaymentSettingsRepository = new MonthlyPaymentSettingsRepository()
    }
    return this.monthlyPaymentSettingsRepository
  }

  static getPaymentsAuditRepository(): PaymentsAuditRepository {
    if (!this.paymentsAuditRepository) {
      this.paymentsAuditRepository = new PaymentsAuditRepository()
    }
    return this.paymentsAuditRepository
  }

  static getOutboundDeliveryRepository(): OutboundDeliveryRepository {
    if (!this.outboundDeliveryRepository) {
      this.outboundDeliveryRepository = new OutboundDeliveryRepository(this.getSequelize())
    }
    return this.outboundDeliveryRepository
  }

  /**
   * Cleanup all connections and resources
   */
  static async cleanup(): Promise<void> {
    try {
      if (this.sequelizeInstance) {
        await this.sequelizeInstance.close()
        console.log('Database connections closed')
      }
    } catch (error) {
      console.error('Error during cleanup:', error)
    }
  }

  /**
   * Initialize container on app startup
   */
  static async initialize(): Promise<void> {
    try {
      // Test database connection and sync models
      await this.getSequelize().authenticate()
      if (process.env.NODE_ENV !== 'production') {
        await this.getSequelize().sync({ alter: true })
        console.log('Database connected and models synchronized successfully')
      } else {
        console.log('Database connected successfully (production mode, sync skipped)')
      }
    } catch (error) {
      console.error('Database connection failed:', error)
      throw error
    }
  }
}

export default Container
