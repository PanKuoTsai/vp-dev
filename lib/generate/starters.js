'use strict';
// Starting points of New Model… for low-speed I/O: a description and a
// behaviour that work as generated, to be changed into the real device.
// The register maps are made up for the purpose (they are no vendor's IP):
// a driver for the real device needs the real map. No VS Code dependency.

const KINDS = ['gpio', 'pwm', 'i2c', 'spi'];

const LABELS = {
  gpio: { label: 'GPIO', description: '4 pins in and out as signals, an interrupt when an input changes; works as generated' },
  pwm: { label: 'PWM', description: 'a signal that goes up and down by PERIOD and DUTY; works as generated' },
  i2c: { label: 'I2C master', description: 'byte commands, with a 256-byte EEPROM at address 0x50 inside to talk to; works as generated' },
  spi: { label: 'SPI master', description: 'byte transfers, with a small flash inside (JEDEC id, read); works as generated' },
};

const head = (name, description, more) => Object.assign({ modelVersion: 1, name, description, regionSize: '0x1000', unmapped: 'ignore' }, more);

/** The description a starter begins with. */
function template(name, kind) {
  if (kind === 'gpio') {
    return head(name, `${name}: 4 general-purpose pins. A pin whose DIR bit is 1 is driven from OUT; the others are read in IN. A change of an input sets its IRQ_STATUS bit.`, {
      starter: 'gpio',
      registers: [
        { name: 'OUT', offset: '0x0', size: 4, access: 'rw', reset: '0x0', description: 'Levels driven on the pins that are outputs' },
        { name: 'IN', offset: '0x4', size: 4, access: 'ro', reset: '0x0', description: 'Levels of the pins' },
        { name: 'DIR', offset: '0x8', size: 4, access: 'rw', reset: '0x0', description: 'Bit n set: pin n is an output' },
        { name: 'IRQ_EN', offset: '0xc', size: 4, access: 'rw', reset: '0x0', description: 'Bit n set: a change of input n raises the interrupt' },
        { name: 'IRQ_STATUS', offset: '0x10', size: 4, access: 'w1c', reset: '0x0', description: 'Inputs that changed; write 1 to clear' },
      ],
      params: [],
      outputs: [{ name: 'irq', description: 'Interrupt request: an enabled input changed' },
        ...[0, 1, 2, 3].map((i) => ({ name: `out_${i}`, description: `Pin ${i} when it is an output` }))],
      inputs: [0, 1, 2, 3].map((i) => ({ name: `in_${i}`, description: `Pin ${i} when it is an input` })),
      state: [{ name: 'level', type: 'uint32_t', description: 'Levels on the inputs' }],
    });
  }
  if (kind === 'pwm') {
    return head(name, `${name}: a pulse-width modulator. While CTRL.ENABLE is set, out is high for DUTY ticks of every PERIOD ticks.`, {
      starter: 'pwm',
      registers: [
        { name: 'CTRL', offset: '0x0', size: 4, access: 'rw', reset: '0x0', description: 'Control', fields: [{ name: 'ENABLE', bits: '0' }] },
        { name: 'PERIOD', offset: '0x4', size: 4, access: 'rw', reset: '0x0', description: 'Ticks in a period' },
        { name: 'DUTY', offset: '0x8', size: 4, access: 'rw', reset: '0x0', description: 'Ticks of a period the output is high' },
        { name: 'COUNT', offset: '0xc', size: 4, access: 'ro', reset: '0x0', description: 'Periods completed' },
      ],
      params: [{ name: 'clock_hz', type: 'uint64_t', default: 1000000, description: 'Counting frequency in Hz' }],
      outputs: [{ name: 'out', description: 'The modulated signal' }],
      inputs: [],
      timers: [{ name: 'period', description: 'The end of a period.' }, { name: 'fall', description: 'The end of the high part.' }],
      state: [{ name: 'high', type: 'bool', description: 'The level of out' }],
    });
  }
  if (kind === 'i2c') {
    return head(name, `${name}: an I2C master driven a byte at a time. Write DATA, then a command to CMD; STATUS.DONE is set when the byte is over, STATUS.NACK when nobody answered. A 256-byte EEPROM at address 0x50 is inside, to have something to talk to.`, {
      starter: 'i2c',
      registers: [
        { name: 'CTRL', offset: '0x0', size: 4, access: 'rw', reset: '0x0', description: 'Control', fields: [{ name: 'ENABLE', bits: '0' }, { name: 'IRQ_EN', bits: '1' }] },
        { name: 'CMD', offset: '0x4', size: 4, access: 'rw', reset: '0x0', description: 'What to do next; it starts when written',
          fields: [{ name: 'START', bits: '0', description: 'Send a start condition first' }, { name: 'WRITE', bits: '1', description: 'Send DATA' },
            { name: 'READ', bits: '2', description: 'Receive a byte into DATA' }, { name: 'STOP', bits: '3', description: 'Send a stop condition afterwards' },
            { name: 'NACK', bits: '4', description: 'With READ: do not acknowledge (the last byte)' }] },
        { name: 'DATA', offset: '0x8', size: 4, access: 'rw', reset: '0x0', description: 'The byte to send, or the byte received' },
        { name: 'STATUS', offset: '0xc', size: 4, access: 'w1c', reset: '0x0', description: 'Status; write 1 to clear',
          fields: [{ name: 'DONE', bits: '0' }, { name: 'NACK', bits: '1', description: 'The byte sent was not acknowledged' }] },
      ],
      params: [{ name: 'bit_hz', type: 'uint64_t', default: 400000, description: 'Bit rate in Hz; a byte takes 9 bits' }],
      outputs: [{ name: 'irq', description: 'Interrupt request: DONE, while CTRL.IRQ_EN' }],
      inputs: [],
      timers: [{ name: 'byte', description: 'The time a byte takes on the bus.' }],
      state: [
        { name: 'selected', type: 'bool', description: 'The EEPROM was addressed since the last start' },
        { name: 'reading', type: 'bool', description: '... for reading' },
        { name: 'first', type: 'bool', description: 'The next byte written is the EEPROM\'s address pointer' },
        { name: 'pointer', type: 'uint32_t', description: 'The EEPROM\'s address pointer' },
        { name: 'address_phase', type: 'bool', description: 'The next byte written is a slave address' },
      ],
    });
  }
  if (kind === 'spi') {
    return head(name, `${name}: an SPI master driven a byte at a time. With CTRL.CS set, a byte written to DATA is shifted out and the byte shifted in is read from DATA once STATUS.DONE is set. A small flash is inside (commands 0x9F: JEDEC id, 0x03: read, 0x05: status), to have something to talk to.`, {
      starter: 'spi',
      registers: [
        { name: 'CTRL', offset: '0x0', size: 4, access: 'rw', reset: '0x0', description: 'Control', fields: [{ name: 'ENABLE', bits: '0' }, { name: 'IRQ_EN', bits: '1' }, { name: 'CS', bits: '2', description: 'Chip select active' }] },
        { name: 'DATA', offset: '0x4', size: 4, access: 'rw', reset: '0x0', description: 'Write: the byte to shift out (the transfer starts). Read: the byte shifted in' },
        { name: 'STATUS', offset: '0x8', size: 4, access: 'w1c', reset: '0x0', description: 'Status; write 1 to clear', fields: [{ name: 'DONE', bits: '0' }] },
      ],
      params: [{ name: 'clock_hz', type: 'uint64_t', default: 10000000, description: 'SPI clock in Hz; a byte takes 8 clocks' }],
      outputs: [{ name: 'irq', description: 'Interrupt request: DONE, while CTRL.IRQ_EN' }],
      inputs: [],
      timers: [{ name: 'byte', description: 'The time a byte takes on the wire.' }],
      state: [
        { name: 'command', type: 'uint32_t', description: 'The flash command of this chip select (0: none yet)' },
        { name: 'count', type: 'uint32_t', description: 'Bytes since the command' },
        { name: 'address', type: 'uint32_t', description: 'The flash address being read' },
        { name: 'shifted_in', type: 'uint32_t', description: 'The byte the flash answered with' },
      ],
    });
  }
  return null;
}

const NEEDS = {
  gpio: { registers: [['OUT'], ['IN'], ['DIR'], ['IRQ_EN'], ['IRQ_STATUS']], outputs: ['irq', 'out_0', 'out_1', 'out_2', 'out_3'], inputs: ['in_0', 'in_1', 'in_2', 'in_3'], state: ['level'] },
  pwm: { registers: [['CTRL', ['ENABLE']], ['PERIOD'], ['DUTY'], ['COUNT']], params: ['clock_hz'], outputs: ['out'], timers: ['period', 'fall'], state: ['high'] },
  i2c: { registers: [['CTRL', ['ENABLE', 'IRQ_EN']], ['CMD', ['START', 'WRITE', 'READ', 'STOP', 'NACK']], ['DATA'], ['STATUS', ['DONE', 'NACK']]], params: ['bit_hz'], outputs: ['irq'], timers: ['byte'],
    state: ['selected', 'reading', 'first', 'pointer', 'address_phase'] },
  spi: { registers: [['CTRL', ['ENABLE', 'IRQ_EN', 'CS']], ['DATA'], ['STATUS', ['DONE']]], params: ['clock_hz'], outputs: ['irq'], timers: ['byte'], state: ['command', 'count', 'address', 'shifted_in'] },
};

/** The behaviour of a starter, as the lines of the user class's body. */
function body(kind) {
  if (kind === 'gpio') {
    return [
      '    // 4 pins. An output pin follows OUT; an input pin is read in IN, and a change of it sets its IRQ_STATUS bit.',
      '    void drive()',
      '    {',
      '        set_out_0((r_DIR & 1) && (r_OUT & 1));',
      '        set_out_1((r_DIR & 2) && (r_OUT & 2));',
      '        set_out_2((r_DIR & 4) && (r_OUT & 4));',
      '        set_out_3((r_DIR & 8) && (r_OUT & 8));',
      '    }',
      '    void update_irq() { set_irq((r_IRQ_STATUS & r_IRQ_EN) != 0); }',
      '',
      '    void input(unsigned pin, bool value)',
      '    {',
      '        const uint32_t bit = 1u << pin, was = s_level;',
      '        s_level = value ? (s_level | bit) : (s_level & ~bit);',
      '        if (s_level != was && !(r_DIR & bit)) r_IRQ_STATUS |= bit;',
      '        update_irq();',
      '    }',
      '    void on_in_0(bool value) override { input(0, value); }',
      '    void on_in_1(bool value) override { input(1, value); }',
      '    void on_in_2(bool value) override { input(2, value); }',
      '    void on_in_3(bool value) override { input(3, value); }',
      '',
      '    uint32_t read_IN(uint32_t value) override { return (s_level & ~r_DIR) | (r_OUT & r_DIR); }',
      '    void after_write_OUT(uint32_t old_value, uint32_t value) override { drive(); }',
      '    void after_write_DIR(uint32_t old_value, uint32_t value) override { drive(); }',
      '    void after_write_IRQ_EN(uint32_t old_value, uint32_t value) override { update_irq(); }',
      '    void after_write_IRQ_STATUS(uint32_t old_value, uint32_t value) override { update_irq(); }',
      '',
      '    // A checkpoint brings back the registers and the input levels; the pins and the interrupt follow from them.',
      '    void after_restore() override { drive(); update_irq(); }',
    ];
  }
  if (kind === 'pwm') {
    return [
      '    // out is high for DUTY ticks of every PERIOD ticks of p_clock_hz, while CTRL.ENABLE is set.',
      '    sc_core::sc_time tick() const { return sc_core::sc_time(1.0 / double(p_clock_hz.get_value()), sc_core::SC_SEC); }',
      '    void level(bool high) { s_high = high; set_out(high); }',
      '',
      '    void begin_period()',
      '    {',
      '        cancel_period();',
      '        cancel_fall();',
      '        if (!(r_CTRL & CTRL_ENABLE_MASK) || r_PERIOD == 0) { level(false); return; }',
      '        level(r_DUTY > 0);',
      '        if (r_DUTY > 0 && r_DUTY < r_PERIOD) start_fall(tick() * r_DUTY);',
      '        start_period(tick() * r_PERIOD);',
      '    }',
      '',
      '    void after_write_CTRL(uint32_t old_value, uint32_t value) override { if ((old_value ^ value) & CTRL_ENABLE_MASK) begin_period(); }',
      '    // PERIOD and DUTY take effect at the next period, as a real one\'s shadow registers do.',
      '    void on_fall() override { level(false); }',
      '    void on_period() override { r_COUNT++; begin_period(); }',
      '',
      '    // A checkpoint brings back the registers, the level and the running period.',
      '    void after_restore() override { set_out(s_high); }',
    ];
  }
  if (kind === 'i2c') {
    return [
      '    // An I2C master a byte at a time: the driver writes DATA, then CMD; a byte later STATUS.DONE is set.',
      '    // Inside, instead of a bus with devices on it, one device: a 256-byte EEPROM at address 0x50.',
      '    // Put your own device in device_write() and device_read(), or more of them, by address.',
      '    static constexpr uint32_t EEPROM_ADDRESS = 0x50;',
      '    uint8_t m_eeprom[256] = {}; // its contents are not kept by a checkpoint',
      '',
      '    /** A byte the master sends. Returns whether a device acknowledged it. */',
      '    bool device_write(uint8_t byte)',
      '    {',
      '        if (s_address_phase) { // the byte after a start: the slave address and the direction',
      '            s_address_phase = false;',
      '            s_selected = (byte >> 1) == EEPROM_ADDRESS;',
      '            s_reading = byte & 1;',
      '            if (s_selected && !s_reading) s_first = true;',
      '            return s_selected;',
      '        }',
      '        if (!s_selected || s_reading) return false;',
      '        if (s_first) { s_first = false; s_pointer = byte; return true; } // the address pointer',
      '        m_eeprom[s_pointer++ & 0xff] = byte;',
      '        return true;',
      '    }',
      '    /** A byte the master receives; 0xff when no device drives the bus. */',
      '    uint8_t device_read() { return s_selected && s_reading ? m_eeprom[s_pointer++ & 0xff] : 0xff; }',
      '',
      '    void after_write_CMD(uint32_t old_value, uint32_t value) override',
      '    {',
      '        if (!(r_CTRL & CTRL_ENABLE_MASK) || running_byte()) return;',
      '        if (value & CMD_START_MASK) s_address_phase = true;',
      '        // The byte is on the bus for 9 bits (8 of data and the acknowledge); a stop alone takes one.',
      '        const double bits = (value & (CMD_WRITE_MASK | CMD_READ_MASK)) ? 9 : 1;',
      '        start_byte_ns(bits * 1e9 / double(p_bit_hz.get_value()));',
      '    }',
      '',
      '    void on_byte() override',
      '    {',
      '        if (r_CMD & CMD_WRITE_MASK) {',
      '            if (!device_write(uint8_t(r_DATA))) r_STATUS |= STATUS_NACK_MASK;',
      '        } else if (r_CMD & CMD_READ_MASK) {',
      '            r_DATA = device_read();',
      '        }',
      '        if (r_CMD & CMD_STOP_MASK) s_selected = false;',
      '        r_CMD = 0;',
      '        r_STATUS |= STATUS_DONE_MASK;',
      '        update_irq();',
      '    }',
      '',
      '    void after_write_STATUS(uint32_t old_value, uint32_t value) override { update_irq(); }',
      '    void after_write_CTRL(uint32_t old_value, uint32_t value) override { update_irq(); }',
      '    void update_irq() { set_irq((r_STATUS & STATUS_DONE_MASK) && (r_CTRL & CTRL_IRQ_EN_MASK)); }',
      '    void after_restore() override { update_irq(); }',
    ];
  }
  if (kind === 'spi') {
    return [
      '    // An SPI master a byte at a time: with CTRL.CS set, a write to DATA shifts the byte out; 8 clocks later',
      '    // STATUS.DONE is set and DATA reads the byte that came in. Inside, instead of a wire, one device: a',
      '    // flash that answers 0x9F (JEDEC id EF 40 18), 0x03 + 3 address bytes (read) and 0x05 (status: 0).',
      '    // Put your own device in device_transfer().',
      '    uint8_t flash_byte(uint32_t address) const { return uint8_t(address ^ (address >> 8)); } // what the flash holds: a pattern',
      '',
      '    /** One byte out, one byte in, while the chip is selected. */',
      '    uint8_t device_transfer(uint8_t out)',
      '    {',
      '        const uint32_t n = s_count++;',
      '        if (n == 0) { s_command = out; s_address = 0; return 0xff; }',
      '        if (s_command == 0x9f) return n == 1 ? 0xef : n == 2 ? 0x40 : n == 3 ? 0x18 : 0x00;',
      '        if (s_command == 0x05) return 0x00; // not busy, not write-enabled',
      '        if (s_command == 0x03) {',
      '            if (n <= 3) { s_address = (s_address << 8) | out; return 0xff; }',
      '            return flash_byte(s_address++);',
      '        }',
      '        return 0xff;',
      '    }',
      '',
      '    void after_write_CTRL(uint32_t old_value, uint32_t value) override',
      '    {',
      '        if ((old_value & CTRL_CS_MASK) && !(value & CTRL_CS_MASK)) { s_command = 0; s_count = 0; } // deselected: the command is over',
      '        update_irq();',
      '    }',
      '',
      '    void after_write_DATA(uint32_t old_value, uint32_t value) override',
      '    {',
      '        if (!(r_CTRL & CTRL_ENABLE_MASK) || running_byte()) { r_DATA = old_value; return; }',
      '        s_shifted_in = (r_CTRL & CTRL_CS_MASK) ? device_transfer(uint8_t(value)) : 0xff;',
      '        start_byte_ns(8e9 / double(p_clock_hz.get_value()));',
      '    }',
      '',
      '    void on_byte() override',
      '    {',
      '        r_DATA = s_shifted_in;',
      '        r_STATUS |= STATUS_DONE_MASK;',
      '        update_irq();',
      '    }',
      '',
      '    void after_write_STATUS(uint32_t old_value, uint32_t value) override { update_irq(); }',
      '    void update_irq() { set_irq((r_STATUS & STATUS_DONE_MASK) && (r_CTRL & CTRL_IRQ_EN_MASK)); }',
      '    void after_restore() override { update_irq(); }',
    ];
  }
  return null;
}

module.exports = { KINDS, LABELS, NEEDS, template, body };
