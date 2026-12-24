using System.Text;
using System.Text.Json;
using Xunit;

namespace Rollgate.SDK.Tests;

public class UserContextHeaderTests
{
    [Fact]
    public void IdAloneNeedsNoHeader()
    {
        Assert.Null(UserContextHeader.Encode(null));
        Assert.Null(UserContextHeader.Encode(new UserContext { Email = "a@b.c" }));
        Assert.Null(UserContextHeader.Encode(new UserContext { Id = "u" }));
        Assert.Null(UserContextHeader.Encode(new UserContext { Id = "u", Email = null!, Attributes = null! }));
    }

    [Fact]
    public void CarriesEmailAndAttributesAsUtf8Json()
    {
        var header = UserContextHeader.Encode(new UserContext
        {
            Id = "u",
            Email = "a@b.c",
            Attributes = new() { ["city"] = "Forlì", ["n"] = 1.5, ["b"] = true }
        });
        var sent = JsonDocument.Parse(Encoding.UTF8.GetString(Convert.FromBase64String(header!))).RootElement;
        Assert.Equal("u", sent.GetProperty("id").GetString());
        Assert.Equal("a@b.c", sent.GetProperty("email").GetString());
        var attributes = sent.GetProperty("attributes");
        Assert.Equal("Forlì", attributes.GetProperty("city").GetString());
        Assert.Equal(1.5, attributes.GetProperty("n").GetDouble());
        Assert.True(attributes.GetProperty("b").GetBoolean());
    }

    [Fact]
    public void NonAsciiTextTakesItsUtf8Size() =>
        Assert.NotNull(UserContextHeader.Encode(new UserContext { Id = "u", Attributes = new() { ["x"] = new string('日', 1500) } }));

    [Fact]
    public async Task HeaderFollowsTheUser()
    {
        using var api = new FakeApi();
        using var client = new RollgateClient(new RollgateConfig { ApiKey = "k", BaseUrl = api.Url, RefreshInterval = TimeSpan.Zero });
        string? Sent() => api.FlagRequests.Last().Header(UserContextHeader.Name);

        var user = new UserContext { Id = "u", Attributes = new() { ["plan"] = "pro" } };
        await client.IdentifyAsync(user);
        Assert.Equal(UserContextHeader.Encode(user), Sent());
        await client.IdentifyAsync(new UserContext { Id = "v" });
        Assert.Null(Sent());
        await client.IdentifyAsync(user);
        Assert.NotNull(Sent());
        await client.ResetAsync();
        Assert.Null(Sent());
        Assert.Empty(api.OtherRequests);
    }

    [Fact]
    public void WhatCannotBeSentIsLeftOut()
    {
        Assert.Null(UserContextHeader.Encode(new UserContext { Id = "u", Attributes = new() { ["x"] = new string('x', 6000) } }));
        Assert.Null(UserContextHeader.Encode(new UserContext { Id = "u", Attributes = new() { ["x"] = double.NaN } }));
        Assert.Null(UserContextHeader.Encode(new UserContext { Id = "u", Attributes = new() { ["x"] = new Action(() => { }) } }));
    }
}
