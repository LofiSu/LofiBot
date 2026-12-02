import { UserError } from '../../shared/errors.ts'
import type { McpToolSourceLike } from '../mcp.ts'
import { guard, schema, type ToolDef } from './types.ts'

/** The owner identity comes from the active Worker, never model arguments. */
export function artifactTools(mcp: McpToolSourceLike): ToolDef[] {
  const owner = (ctx: {sessionId:string;ticketId?:string}) => ({sessionId:ctx.sessionId,...(ctx.ticketId?{ticketId:ctx.ticketId}:{})})
  return [{
    name:'read_artifact', description:'Read a bounded text artifact from an MCP result owned by this Worker; binary artifacts return metadata.',
    parameters:schema({server:{type:'string'},id:{type:'string'}}),roles:['worker'],
    run:guard('worker','read_artifact',async(args,ctx)=>{
      if(!mcp.readArtifact) throw new UserError('artifact reading unavailable')
      return mcp.readArtifact(String(args.server),String(args.id),owner(ctx))
    }),
  },{
    name:'release_artifact', description:'Release an MCP result artifact owned by this Worker.',
    parameters:schema({server:{type:'string'},id:{type:'string'}}),roles:['worker'],
    run:guard('worker','release_artifact',async(args,ctx)=>{
      if(!mcp.releaseArtifact) throw new UserError('artifact release unavailable')
      return mcp.releaseArtifact(String(args.server),String(args.id),owner(ctx))
    }),
  }]
}
