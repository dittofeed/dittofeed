export default function EmailPreview({ body }: { body: string }) {
  return (
    <iframe
      srcDoc={`<!DOCTYPE html>${body}`}
      title="email-body-preview"
      // Email bodies can contain end-user controlled values (user properties
      // are rendered without escaping). Sandboxing prevents scripts in the
      // body from running with the dashboard's origin.
      sandbox="allow-popups allow-popups-to-escape-sandbox"
      style={{
        border: "none",
        height: "100%",
        width: "100%",
      }}
    />
  );
}
