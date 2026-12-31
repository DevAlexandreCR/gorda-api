import { DataTypes, QueryInterface } from 'sequelize'

export async function up(queryInterface: QueryInterface): Promise<void> {
  await queryInterface.createTable('whatsapp_outbound_deliveries', {
    id: {
      type: DataTypes.BIGINT,
      primaryKey: true,
      autoIncrement: true,
      allowNull: false,
    },
    wp_client_id: {
      type: DataTypes.STRING(64),
      allowNull: false,
    },
    recipient: {
      type: DataTypes.STRING(191),
      allowNull: true,
    },
    transport: {
      type: DataTypes.STRING(50),
      allowNull: false,
    },
    message_kind: {
      type: DataTypes.STRING(120),
      allowNull: true,
    },
    provider_message_id: {
      type: DataTypes.STRING(191),
      allowNull: true,
    },
    chat_message_id: {
      type: DataTypes.STRING(191),
      allowNull: true,
    },
    status: {
      type: DataTypes.STRING(20),
      allowNull: false,
    },
    accepted_at: {
      type: DataTypes.BIGINT,
      allowNull: true,
    },
    sent_at: {
      type: DataTypes.BIGINT,
      allowNull: true,
    },
    delivered_at: {
      type: DataTypes.BIGINT,
      allowNull: true,
    },
    read_at: {
      type: DataTypes.BIGINT,
      allowNull: true,
    },
    failed_at: {
      type: DataTypes.BIGINT,
      allowNull: true,
    },
    error_code: {
      type: DataTypes.STRING(32),
      allowNull: true,
    },
    error_title: {
      type: DataTypes.STRING(255),
      allowNull: true,
    },
    billable: {
      type: DataTypes.BOOLEAN,
      allowNull: true,
    },
    pricing_category: {
      type: DataTypes.STRING(40),
      allowNull: true,
    },
    pricing_type: {
      type: DataTypes.STRING(40),
      allowNull: true,
    },
    pricing: {
      type: DataTypes.JSONB,
      allowNull: true,
    },
    pricing_status: {
      type: DataTypes.STRING(20),
      allowNull: true,
    },
    created_at: {
      type: DataTypes.BIGINT,
      allowNull: false,
    },
  })

  await queryInterface.addIndex(
    'whatsapp_outbound_deliveries',
    ['wp_client_id', 'provider_message_id'],
    {
      unique: true,
      name: 'whatsapp_outbound_deliveries_line_provider_uq',
    }
  )
  await queryInterface.addIndex('whatsapp_outbound_deliveries', ['created_at'], {
    name: 'whatsapp_outbound_deliveries_created_at_idx',
  })
}

export async function down(queryInterface: QueryInterface): Promise<void> {
  await queryInterface.dropTable('whatsapp_outbound_deliveries')
}
