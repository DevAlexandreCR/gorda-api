import { pinTextNote } from '../PinTextNote'

describe('pinTextNote', () => {
  it.each<[string, string | null]>([
    ['frente a la panadería', 'frente a la panadería'],
    ['  casa   azul \n de rejas ', 'casa azul de rejas'],
    ['Hola buenas noches, un servicio por favor', null],
    ['hola necesito un taxi aquí porfa', null],
    ['gracias', null],
    ['¿me pueden recoger acá?', null],
    ['llevo una mascota', 'llevo una mascota'],
    ['pago con transferencia', 'pago con transferencia'],
    ['', null],
    ['   ', null],
  ])('pinTextNote(%j) === %j', (input, expected) => {
    expect(pinTextNote(input)).toBe(expected)
  })

  it('cuts a reference longer than the comment bound to 240 characters, as a prefix of the input', () => {
    const longReference = 'casa de dos pisos con porton verde cerca al parque principal '.repeat(6)
    expect(longReference.length).toBeGreaterThan(300)

    const note = pinTextNote(longReference)

    expect(note).not.toBeNull()
    expect((note as string).length).toBeLessThanOrEqual(240)
    expect(longReference.startsWith(note as string)).toBe(true)
  })
})
