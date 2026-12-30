export function v4_int_to_packed(address: number): Uint8Array {
  if (address < 0 || address > 4294967295) {
    const error = new Error('Address negative or too large for IPv4');
    error.name = 'ValueError';
    throw error;
  }
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, address);
  return bytes;
}
