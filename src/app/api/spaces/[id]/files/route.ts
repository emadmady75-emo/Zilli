import { tasks } from '../../task-service';

type Context={params:Promise<{id:string}>};
export async function GET(request:Request,context:Context) {return tasks.files(request,(await context.params).id);}
