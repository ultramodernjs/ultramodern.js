export const loader = ({ params }: { params: Record<string, string> }) => {
  const id = params['id'];
  if (id === undefined) {
    throw new Error('Missing required user id');
  }
  return { id };
};
