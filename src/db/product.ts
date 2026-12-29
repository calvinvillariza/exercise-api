import { Product } from "../types/product";

const DB_LATENCY_MS = 2000;

const products: Product[] = [
  { id: 1, name: "Wireless Mouse", price: 25.0 },
  { id: 2, name: "Mechanical Keyboard", price: 89.0 },
  { id: 3, name: "USB-C Hub", price: 34.5 },
];

const delay = (ms: number) => {
  return new Promise((resolve) => setTimeout(resolve, ms));
};

let callCount = 0;
const getProductById = async (id: number) => {
  callCount++;
  console.log(`DB CALL #${callCount} for product ${id}`);
  await delay(DB_LATENCY_MS);

  const product = products.find((p) => p.id === id);

  return product ? { ...product } : null;
};

const updateDirectly = async (id: number, changes: Product) => {
  await delay(DB_LATENCY_MS);

  const index = products.findIndex((p) => p.id === id);

  if (index === -1) throw new Error("Product does not exist");

  // `id` goes last so a request body can't change which product this is.
  products[index] = { ...products[index], ...changes, id };

  return { ...products[index] };
};

export const DB_Product = {
  getProductById,
  updateDirectly,
};
