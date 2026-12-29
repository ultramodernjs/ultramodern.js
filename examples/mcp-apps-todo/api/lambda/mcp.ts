import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/server';
import {
  createBffHandlers,
  registerUiResources,
} from '@modern-js/mcp-apps/server';
import { z } from 'zod';
import { addTodo, listTodos } from '../server/store';

async function createServer(request: Request) {
  const server = new McpServer({ name: 'todo-mcp', version: '1.0.0' });
  const ui = await registerUiResources(server, { request });
  const resourceUri = ui['todos'];
  if (resourceUri === undefined || resourceUri === '') {
    throw new Error(
      'Missing todos UI resource URI. Check the views.todos configuration.',
    );
  }
  const localResourceUri = ui['local'];
  if (localResourceUri === undefined || localResourceUri === '') {
    throw new Error(
      'Missing local UI resource URI. Check the views.local configuration.',
    );
  }
  registerAppTool(
    server,
    'list_todos',
    {
      description: 'List todos and open the todo card.',
      inputSchema: z.object({}),
      _meta: { ui: { resourceUri } },
    },
    () => ({
      content: [{ type: 'text', text: 'Todo list opened.' }],
      structuredContent: { todos: listTodos() },
    }),
  );
  registerAppTool(
    server,
    'local_todos',
    {
      description: 'Local todo card.',
      inputSchema: z.object({}),
      _meta: { ui: { resourceUri: localResourceUri } },
    },
    () => ({ content: [], structuredContent: { todos: listTodos() } }),
  );
  server.registerTool(
    'add_todo',
    {
      description: 'Add a todo.',
      inputSchema: z.object({ title: z.string().min(1) }),
    },
    ({ title }) => ({
      content: [{ type: 'text', text: `Added: ${title}` }],
      structuredContent: { todo: addTodo(title) },
    }),
  );
  return server;
}
export const { POST, GET, DELETE } = createBffHandlers(createServer);
