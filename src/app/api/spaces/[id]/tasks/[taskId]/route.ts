import { tasks } from '../../../task-service';

type Context={params:Promise<{id:string;taskId:string}>};
export async function PATCH(request:Request,context:Context) {const {id,taskId}=await context.params;return tasks.edit(request,id,taskId);}
export async function DELETE(request:Request,context:Context) {const {id,taskId}=await context.params;return tasks.remove(request,id,taskId);}
