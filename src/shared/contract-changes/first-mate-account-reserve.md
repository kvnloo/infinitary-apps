# Reserve an account's allowance for the first mate

A view asks the new `inf:accounts:crew-reserve` request to save an integer percentage (1 to 99) or, with null, remove a first-mate reserve on one of the home's own accounts with a metered allowance.
An account's view gains an optional `crewReservePercent`, and a work posture's account hold gains an optional `reservePercent` so paused crew tasks say when they are held for the reserve and when they go on.
An older view ignores both new fields and still renders the standard paused-until-reset posture; an older home answers the new request as an unknown request, which the view shows as its save failing.
