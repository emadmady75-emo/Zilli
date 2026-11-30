import { DELETE as remove } from '../route';

export const runtime='nodejs';
export async function DELETE(request:Request) {
  return remove(request);
}
