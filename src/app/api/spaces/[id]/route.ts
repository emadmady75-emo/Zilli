import { spaces } from '../service';

type Context={params:Promise<{id:string}>};
export async function PATCH(request:Request,context:Context) {return spaces.edit(request,(await context.params).id);}
export async function DELETE(request:Request,context:Context) {return spaces.remove(request,(await context.params).id);}
