using Google.Protobuf;
using Libneo.V1;
using Neo.Core;
using Neo.V1;

namespace Neo.Core.Tests;

public class ScaffoldTests
{
    // Neo.Proto's generated code (both packages) round-trips through the wire format.
    [Fact]
    public void ProtoMessagesRoundTrip()
    {
        var config = ClientIdentity.Config("1.0.0", "Windows 10.0.26100");
        config.Capabilities.Add("e2ee-audio-v1");
        var back = ClientConfig.Parser.ParseFrom(config.ToByteArray());
        Assert.Equal(config, back);
        Assert.Equal(ClientIdentity.ClientName, back.ClientName);

        var hello = new Hello { ProtoMajor = 2, ClientName = "test" };
        Assert.Equal(hello, Hello.Parser.ParseFrom(hello.ToByteArray()));
    }
}
