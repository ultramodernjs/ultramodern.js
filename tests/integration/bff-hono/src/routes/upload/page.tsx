import { upload } from '@api/lambda/upload';
import React, { useEffect } from 'react';

const getMockImage = () => {
  const imageData =
    'iVBORw0KGgoAAAANSUhEUgAAAAUAAAAFCAYAAACNbyblAAAAHElEQVQI12P4//8/w38GIAXDIBKE0DHxgljNBAAO9TXL0Y4OHwAAAABJRU5ErkJggg==';
  const blob = new Blob(
    [Uint8Array.from(atob(imageData), c => c.charCodeAt(0))],
    { type: 'image/png' },
  );

  return new File([blob], 'mock_image.png', { type: 'image/png' });
};

const Page = () => {
  const [file, setFile] = React.useState<FileList | null>(null);
  const [fileName, setFileName] = React.useState<string>('');
  const setFileNameFromUploadResponse = (result: unknown) => {
    if (typeof result !== 'object' || result === null) {
      return;
    }
    const data = 'data' in result ? result.data : undefined;
    if (typeof data === 'object' && data !== null) {
      if ('file_name' in data && typeof data.file_name === 'string') {
        setFileName(data.file_name);
        return;
      }
      const nested = 'data' in data ? data.data : undefined;
      if (
        typeof nested === 'object' &&
        nested !== null &&
        'file_name' in nested &&
        typeof nested.file_name === 'string'
      ) {
        setFileName(nested.file_name);
        return;
      }
    }
    setFileName('');
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setFile(e.target.files);
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const formData = new FormData();
    if (file !== null) {
      for (const image of Array.from(file)) {
        formData.append('images', image);
      }
      await fetch('/bff-api/upload', {
        method: 'POST',
        body: formData,
      });
    }
  };
  const click = () => {
    const image = file?.item(0) ?? null;
    if (image === null) {
      return;
    }
    upload({
      files: {
        images: image,
      },
    }).then(setFileNameFromUploadResponse);
  };

  useEffect(() => {
    // No fetch fallback on purpose: the test must fail when the generated
    // upload client breaks instead of silently downgrading to raw fetch.
    const mockImage = getMockImage();
    upload({
      files: {
        images: mockImage,
      },
    }).then(setFileNameFromUploadResponse);
  }, []);

  return (
    <>
      <h1>File Upload</h1>
      <p className="mock_file">{fileName}</p>
      <form onSubmit={handleSubmit}>
        <input multiple type="file" onChange={handleChange} />
        <button type="submit">基于 fetch upload</button>
      </form>
      <div>
        <input multiple type="file" onChange={handleChange} />
        <button onClick={click}>一体化调用 upload</button>
      </div>
    </>
  );
};

export default Page;
