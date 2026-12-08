import { tasks } from '../../task-service';

type Context={params:Promise<{id:string}>};
export async function GET(request:Request,context:Context) {return tasks.list(request,(await context.params).id);}
export async function POST(request:Request,context:Context) {return tasks.create(request,(await context.params).id);}
