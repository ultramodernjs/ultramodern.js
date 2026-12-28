export const loader = ({ params }: { params: Record<string, string> }) => ({
  id: params['id'],
});
