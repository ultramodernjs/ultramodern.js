import styled from 'styled-components';
import tw from 'twin.macro';

const ConfigTest = () => {
  const DirectColorDiv = styled.div(tw`w-[200px] h-[50px] bg-yellow-300`);

  return <DirectColorDiv data-testid="tailwind-v3-macro">tw</DirectColorDiv>;
};

export default ConfigTest;
