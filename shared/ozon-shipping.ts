// Ozon's logical HTTP-200 errors are not temporary network failures.
export function ozonShippingRejection(message: string): 'duplicate' | 'city' | null {
  if (/tracking\s+number\s+used\s+before/i.test(message)) return 'duplicate';
  if (/city\s+not\s+active/i.test(message)) return 'city';
  return null;
}

const norm = (value: unknown) => String(value ?? '').trim().toLowerCase()
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
const phone = (value: unknown) => String(value ?? '').replace(/\D/g, '').replace(/^(?:00212|212|0)/, '');

// Only explicit renames, never fuzzy/substring matches between neighbourhoods.
const renamedCities: Record<string, string> = {
  'jorf el melha-ouzzane': 'jorf el melha',
};

export function resolveOzonRejectedCity(data: any, rejectedId: string, cityName: string): string | null {
  const cities = data?.CITIES;
  if (!cities || typeof cities !== 'object' || Array.isArray(cities)) return null;
  const rows = Object.entries(cities).map(([key, city]: [string, any]) => ({
    id: String(city?.ID ?? key), name: norm(city?.NAME),
  })).filter(city => /^\d+$/.test(city.id) && city.name);
  // A still-listed city can be disabled for this account: do not bypass it.
  if (rows.some(city => city.id === rejectedId)) return null;
  const requested = norm(cityName);
  const name = renamedCities[requested] || requested;
  const matches = rows.filter(city => city.name === name);
  return matches.length === 1 ? matches[0].id : null;
}

// A duplicate acknowledgement alone is not proof that this order was shipped.
// Verify the parcel under the selected account and match its immutable details.
// Missing, conflicting or unfamiliar response shapes deliberately fail closed.
export function verifiedOzonParcel(data: any, tracking: string, input: {
  customerName: string; phone: string; address: string; totalPrice: number;
}): boolean {
  const envelope = data?.['PARCEL-INFO'];
  if (!envelope || /error|fail/i.test(String(envelope.RESULT ?? '')) ||
      /error|fail/i.test(String(data?.CHECK_API?.RESULT ?? ''))) return false;
  const info = envelope.INFOS;
  if (!info || typeof info !== 'object' || Array.isArray(info)) return false;
  const read = (...keys: string[]) => keys.map(key => info[key]).find(value => value != null);
  const returnedTracking = read('TRACKING-NUMBER', 'tracking-number', 'tracking_number');
  const receiver = read('RECEIVER', 'receiver', 'parcel-receiver');
  const recipientPhone = read('PHONE', 'phone', 'parcel-phone');
  const address = read('ADDRESS', 'address', 'parcel-address');
  const price = read('PRICE', 'price', 'parcel-price');
  return returnedTracking === tracking &&
    !!norm(input.customerName) && norm(receiver) === norm(input.customerName) &&
    phone(input.phone).length === 9 && phone(recipientPhone) === phone(input.phone) &&
    !!norm(input.address) && norm(address) === norm(input.address) &&
    price != null && String(price).trim() !== '' &&
    Number.isFinite(Number(price)) && Number(price) === Math.round(input.totalPrice / 100);
}
