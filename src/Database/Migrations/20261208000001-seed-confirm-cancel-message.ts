import { QueryInterface } from 'sequelize'

const MESSAGE_TEXT = '¿Quieres cancelar tu servicio?'

const INTERACTIVE = {
  body: { text: MESSAGE_TEXT },
  type: 'button',
  action: {
    buttons: [
      { type: 'reply', reply: { id: 'CANCEL', title: 'Sí, cancelar' } },
      { type: 'reply', reply: { id: 'KEEP', title: 'No, continuar' } },
    ],
  },
}

export async function up(queryInterface: QueryInterface): Promise<void> {
  await queryInterface.sequelize.query(
    `
    INSERT INTO chatbot_messages (id, name, description, message, enabled, interactive, created_at, updated_at)
    VALUES (
      'CONFIRM_CANCEL',
      'Confirmar cancelación',
      'Enviado cuando el texto del cliente sobre cancelar es ambiguo (pregunta o negación); pide confirmar con los botones CANCEL y KEEP antes de cancelar el servicio.',
      :message,
      true,
      :interactive::jsonb,
      NOW(),
      NOW()
    )
    ON CONFLICT (id) DO NOTHING
  `,
    {
      replacements: {
        message: MESSAGE_TEXT,
        interactive: JSON.stringify(INTERACTIVE),
      },
    }
  )
}

export async function down(queryInterface: QueryInterface): Promise<void> {
  await queryInterface.sequelize.query(`DELETE FROM chatbot_messages WHERE id = 'CONFIRM_CANCEL'`)
}
